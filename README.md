# dsh-tool-router

## Overview (English)

dsh-tool-router is a routing plugin for DeepSeek Harness (DSH). On the `agent/pre-step` event it makes a single-hop Decision API (`vllm-sr/d3-turbo`) judgment over a combined candidate pool of invocable skills and registered tools (`data/tools.json`); when a winner clears the probability threshold it injects one advisory `<tool_relevance>` hint. It never executes tools, never edits the roster or tool definitions, and is fail-open: any error, timeout or incomplete snapshot means no injection and no interruption to the step.

It replaces `dsh-skill-suggest` (mutually exclusive — do not enable both) and ships a read-only update-check CLI.

### Quick start

```bash
dsh plugin --profile web add github:heavenyu1982yu/dsh-tool-router
```

Restart DSH after install (`cordis.patch.yml` has no hot reload). The bundled `data/tools.json` ships as the author's local registry snapshot; register your own tools in `~/.dsh/TOOL-REGISTRY.md`, then run `node index.mjs sync --apply` to build your own snapshot. `check` and `sync` are read-only; only `--apply` writes. Set `DECISION_API_KEY` (env or `~/.dsh/.credentials.yaml`). Verified with `node --test` (69/69).

---

统一「技能 + 工具」候选池的 DeepSeek Harness（DSH）路由插件。在 `agent/pre-step` 事件上，用当前用户请求对候选池做一次判定（Decision API / d3-turbo），命中则注入一条 advisory `<tool_relevance>` 提示，帮助模型选对技能或工具。

**这是 `dsh-skill-suggest` 的合并升级版**：候选池从"仅技能"扩展到"技能 + 工具"，判定逻辑同源。

## 能力

- **统一候选池**：可调用技能（`modelInvocable`）+ 已登记工具（`data/tools.json`）合并成一个候选集，一次判定选最匹配项。
- **advisory 注入**：只加一条 `<tool_relevance>` 提示块（`Ignore this if it does not fit`），不改 roster、不改工具定义、不强制调用。
- **fail-open**：判分服务挂/超时/快照不完整/任何异常，一律不注入，绝不阻塞步骤；每道门写 JSONL trace 留痕。
- **只读巡检 CLI**：`node index.mjs check` 打印工具更新报告（current→latest / needsPatch），不执行任何升级。
- **新装工具登记 CLI**：`sync` 只读比对注册表与快照报缺口，`add` 登记新工具，`sync --apply` 补占位——补齐"装了工具却进不了候选池"的闭环。

## 与 dsh-skill-suggest 的关系（互斥）

本插件在功能上完全覆盖并超越了 `dsh-skill-suggest`。**二者不要同时启用** —— 两者都挂 `agent/pre-step`、都注入 advisory 提示，并存会双重注入、互相污染上下文。

启用本插件前，请先停用或卸载旧插件（二选一）：

```yaml
# 方式一：在 profile cordis.patch.yml 里速关
- id: skill-suggest
  config:
    enabled: false
```

```bash
# 方式二：卸载
dsh plugin --profile web remove dsh-skill-suggest
```

路由判定逻辑从 `dsh-skill-suggest` 复用，遵循其 MIT 许可（Copyright (c) 2026 DM）。

## 安装

作为 DSH bundle 安装（自带 `cordis.patch.yml`，自动注入配置）：

```bash
dsh plugin --profile web add ./dsh-tool-router
```

改动 `cordis.patch.yml` 需**重启 DSH** 才生效（无热加载）。

## 配置项

在 `cordis.patch.yml` 的 `config:` 段调整：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 设 `false` 可整体速关，插件仍挂但不注入 |
| `endpoint` | `https://decision.vllm-sr.ai/v1/systemone` | Decision API 端点 |
| `model` | `vllm-sr/d3-turbo` | 判定模型 |
| `timeoutMs` | `12000` | 单次判定超时 |
| `minProbability` | `0.5` | 胜者概率低于此值视为模糊题，不注入 |
| `chunk` | `250` | 候选分片大小（Decision API 单 choice ≤255 options 硬限制） |
| `tracePath` | `null` | `null` = 默认 `~/.dsh/tool-router.trace.jsonl`；env `DSH_TOOL_ROUTER_TRACE` 可覆盖 |

判定 key 从环境变量 `DECISION_API_KEY` 或 `~/.dsh/.credentials.yaml` 的 `refs.DECISION_API_KEY` 读取，不写入任何日志或稿件。

## CLI

```bash
node index.mjs tools     # 列出已登记工具（id / name / section）
node index.mjs check     # 只读巡检工具更新，打印 current→latest / needsPatch 报告（末尾附注册表漂移）
node index.mjs sync      # 只读比对注册表与快照，打印缺口（默认不写盘）
node index.mjs sync --apply  # 把缺口补成 needsEnrichment 占位条目写入 tools.json
node index.mjs add --id X --name Y --kind tool|skill --section mcp|cli|service|cloud [--description D --entry E --version V]  # 登记新工具（按 id 去重）
node index.mjs bump --id X --version V [--apply] [tools.json]  # 升级后回填 version（默认 dry-run 只预览；--apply 才写；只改 version 不动补丁）
node index.mjs --help    # 帮助
```

`check` 只报告、不升级；升级须人工确认并 replay `LOCAL-PATCHES`。`sync` 默认只读，只有 `--apply` 才写入。

## 数据源分工：注册表 vs 快照

插件同时面对两份"工具清单"，职责严格分离——**先改哪边，取决于你动的是"账本"还是"路由输入"**。

| 文件 | 角色 | 谁写 | 插件是否写 | 落后了怎么追平 |
| --- | --- | --- | --- | --- |
| `~/.dsh/TOOL-REGISTRY.md` | 登记入口 / 权威源 / 唯一账本（人写人读，沿用 `~/.dsh/AGENTS.md`「新装义务」纪律） | 人（装机后手工登记） | **从不写**（只读） | 无需追平——它就是源头 |
| `data/tools.json` | 机器可读路由快照 / 候选池来源（程序写程序读） | 插件 CLI（`sync --apply` / `add` / `bump`） | **是**（唯一写盘对象） | `sync --apply` 补占位 → `add` 补全 → `check` 漂移归零 |

**读写边界（代码证据）**：

- 插件**只读**注册表：`index.mjs:10` 的 `DEFAULT_REGISTRY_PATH` 指向 `~/.dsh/TOOL-REGISTRY.md`；`index.mjs:37-44` 的 `readRegistryText()` 用 `readFileSync`（`:40`）读取；`index.mjs:152`（`check`）与 `index.mjs:178`（`sync`）把它传给 `findDrift()` 做漂移比对。**没有任何 `writeFileSync` 指向注册表路径**。
- 插件**唯一写盘对象是快照**：`lib/registry.mjs:167` / `:176`（`addTool`）、`:199`（`applyDrift`）、`:218`（`bumpVersion`）四处 `writeFileSync` 全部只写 `tools.json`。
- **权威流向单向**：`TOOL-REGISTRY.md`（人写）→ `sync --apply` → `tools.json`（快照），**绝无反向写回**——插件永远不会把快照内容写回账本。

**先改哪边（决策清单）**：

1. **装了新工具** → 先改 `TOOL-REGISTRY.md`（登记入口），再 `node index.mjs sync --apply`，再 `node index.mjs add ...` 补全，最后 `node index.mjs check` 确认漂移归零。
2. **工具升级** → 先人工升级 + 重放 `LOCAL-PATCHES`，再 `node index.mjs bump --id X --version V --apply` 回填快照版本。
3. 两条链路都**不改插件源码、不重启 DSH**（CLI 即时生效）；细节见下方「新装工具登记」「升级后回填版本」两节。

一句话**收尾**：插件只是挂在注册表旁的机器可读镜像 + 路由层——账本（`TOOL-REGISTRY.md`）永远不被程序改写。

## 新装工具登记

候选池 `data/tools.json` 是一份静态快照，新装的工具不会自动进入路由判定。本机「新装工具」的完整闭环（DM 拍板的方案②）：

1. **装工具**：按常规流程安装（CLI / MCP / 常驻服务 / 云端 API）。
2. **登记 TOOL-REGISTRY.md**：这是登记入口（沿用 `~/.dsh/AGENTS.md` 的「新装义务」纪律），把新工具写进 `~/.dsh/TOOL-REGISTRY.md` 对应分节（一 MCP / 二 CLI / 三 常驻服务 / 四 云端 API）。**不要直接编辑 tools.json**。
3. `node index.mjs sync --apply`：把注册表里有、快照里缺的名字补成占位条目（只写真实出现的名字与分节）。
4. `node index.mjs add --id ... --name ... --kind ... --section ... --description ... --entry ... --version ...`：把 `sync --apply` 补入的占位条目补全（同 id 占位会被覆盖并把 `needsEnrichment` 标记去掉，保留 `source` 来源），或直接登记一个全新工具。**已补全的是真实条目，再次 add 同 id 会被拒绝覆盖** —— 要改内容请先确认不是误操作。
5. `node index.mjs check` 兜底：末尾「工具注册表漂移」段应归零；若仍报缺口，重复 3-4 步。

**`needsEnrichment: true` 的含义**：该条目是从注册表同步来的占位，只有 `id` / `name` / `section` 可信，`description` / `entry` / `version` 一律留空——**绝不从 prose 编造字段**。看到此标记即表示需要用 `add` 补全后才能进入高质量路由判定；补全后标记自动消失。

`sync --apply` 只补名字/分节占位，其余字段留空待人工补全，绝不从注册表 prose 编造。若某个缺口是规则说明行（含「一律」「见 ~/」等措辞），`sync` 会自动跳过，不当作工具。

## 升级后回填版本

`check` 发现工具有了新版本、人工升级完成后，快照里的 `version` 仍是旧值，`check` 的 `current` 会一直显示旧版本。用 `bump` 回填（这是"发现→升级→回填"链路的最后一段）：

```bash
node index.mjs bump --id 'mcp__trendradar__*' --version 6.13.0           # 默认 dry-run：只打印 id: oldV → newV (dry-run)，不写盘
node index.mjs bump --id 'mcp__trendradar__*' --version 6.13.0 --apply   # 才真正把 version 写回 tools.json
```

- **只改 `version` 一个字段**：补丁（`patches` / `needsPatch`）、来源（`source`）、描述、`updateCmd` 等全部原样保留——升级后更要重放 `LOCAL-PATCHES`，回填绝不能把补丁清掉。
- **默认 dry-run**：不加 `--apply` 只读预览、绝不写盘；找不到 id 报错退出 1。
- **回填后 `check` 的 `current` 才是新值**，漂移与版本报告才闭合。版本值不做语义化强校验，`1.3.13-alpha`、`v6.12.0` 均可原样回填。

## 观测

每道门（reject / disabled / dup / no-turn / snapshot-incomplete / no-candidates / low-probability / suggested / error）都写一行 JSONL 到 trace 文件，含 ISO 时间戳。boot 时写一条 `stage=boot` 记录，用于区分"插件没挂上"vs"挂上但早退"。

## 验证

```bash
node --check plugin.mjs && node --check index.mjs
node --test
```

## 许可

MIT License — Copyright (c) 2026 DM。判定逻辑复用自 `dsh-skill-suggest`（同许可/同署名）。
