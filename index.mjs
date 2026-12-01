// dsh-tool-router — CLI 入口（node index.mjs <subcommand>）。
// 五个子命令：tools / check / sync / add / --help。
// 零 npm 依赖；工具注册表由兄弟模块 ./lib/registry.mjs 提供，
// 用惰性动态 import 解耦（lib 未落盘时给出明确报错而非崩溃）。
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

const DEFAULT_REGISTRY_PATH = resolve(homedir(), ".dsh", "TOOL-REGISTRY.md");

const HELP = `dsh-tool-router — 统一技能/工具路由插件

用法:
  node index.mjs tools    列出已登记工具（id / name / section）
  node index.mjs check    只读巡检工具更新，打印 current→latest / needsPatch 报告（末尾附注册表漂移）
  node index.mjs sync [--apply]  只读比对注册表与快照；--apply 才补入 needsEnrichment 占位条目
  node index.mjs add --id X --name Y --kind tool|skill --section mcp|cli|service|cloud [--description D --entry E --version V]  登记一个新工具（按 id 去重）
  node index.mjs bump --id X --version V [--apply] [tools.json]  升级后回填 version：默认 dry-run 只预览，--apply 才写；只改 version 不动补丁
  node index.mjs --help   显示本帮助

说明:
  check 只读巡检，不执行任何升级；升级须人工确认并 replay LOCAL-PATCHES。
  sync 默认只读；--apply 只补名字/分节占位，其余字段留空待人工补全，绝不从 prose 编造。
  判定后端 Decision API 的 key 从 ~/.dsh/.credentials.yaml refs.DECISION_API_KEY 读取。
`;

async function loadRegistry() {
  return import("./lib/registry.mjs");
}

async function loadUpdateCheck() {
  return import("./lib/update-check.mjs");
}

// registry 文本可注入（deps.registryText / deps.registryPath）便于测试；只读、fail-open。
function readRegistryText(deps = {}) {
  if (typeof deps.registryText === "string") return deps.registryText;
  try {
    return readFileSync(deps.registryPath ?? DEFAULT_REGISTRY_PATH, "utf8");
  } catch {
    return "";
  }
}

// checkUpdates 报告的纯展示格式化（不参与判定，判定全在 lib/update-check.mjs）。
// status 为 unknown 时如实打印，绝不伪装成 [ok] 全绿。
export function formatCheckReport(report) {
  const rows = Array.isArray(report) ? report : [];
  const lines = ["=== dsh-tool-router 更新巡检（只读） ==="];
  if (!rows.length) {
    lines.push("（无工具可巡检）");
  } else {
    for (const row of rows) {
      const current = row.current ?? "unknown";
      const latest = row.latest ?? "unknown";
      const state = row.status ?? "unknown";
      lines.push(
        `${row.id ?? "?"}: ${current} → ${latest}  [${state}]${row.needsPatch ? " [needsPatch]" : ""}${row.error ? `  (${row.error})` : ""}`,
      );
    }
  }
  lines.push("");
  lines.push("升级须人工确认并 replay LOCAL-PATCHES；本命令不执行任何升级。");
  return `${lines.join("\n")}\n`;
}

// 漂移报告的纯展示格式化：只读，不写入。
export function formatDriftReport(drift) {
  const missing = Array.isArray(drift?.missing) ? drift.missing : [];
  const lines = ["=== 工具注册表漂移（只读，不自动写入） ==="];
  if (!missing.length) {
    lines.push("（无漂移：注册表工具均已在快照中）");
  } else {
    lines.push(`注册表有而快照无 ${missing.length} 个工具：`);
    for (const m of missing) {
      lines.push(`  - ${m.id ?? "?"}  [section=${m.section ?? "?"}]`);
    }
    lines.push("补入占位请运行 node index.mjs sync --apply（只补名字/分节，字段待人工补全）。");
  }
  return `${lines.join("\n")}\n`;
}

// argv / deps 可注入，便于 node --test 做入口级测试（exec 桩不发真实网络命令）。
// write / writeErr 可注入，测试无需劫持 process.stdout。
export async function main(argv = process.argv, deps = {}) {
  const write = deps.write ?? ((s) => process.stdout.write(s));
  const writeErr = deps.writeErr ?? ((s) => process.stderr.write(s));
  const [, , subcommand, ...rest] = argv;
  if (!subcommand || subcommand === "--help" || subcommand === "-h") {
    write(HELP);
    return 0;
  }

  if (subcommand === "tools") {
    let registry;
    try {
      registry = await loadRegistry();
    } catch (error) {
      writeErr(`无法加载 ./lib/registry.mjs: ${String(error?.message ?? error)}\n`);
      return 2;
    }
    if (typeof registry.loadTools !== "function") {
      writeErr("lib/registry.mjs 未导出 loadTools\n");
      return 2;
    }
    const tools = registry.loadTools();
    const rows = Array.isArray(tools) ? tools : [];
    if (!rows.length) {
      write("（工具清单为空）\n");
      return 0;
    }
    const width = (key, fallback = "") =>
      Math.max(key.length, ...rows.map((t) => String(t[key] ?? fallback).length));
    const idW = width("id");
    const nameW = width("name");
    write(
      `${"id".padEnd(idW)}  ${"name".padEnd(nameW)}  section\n`,
    );
    for (const tool of rows) {
      write(
        `${String(tool.id ?? "").padEnd(idW)}  ${String(tool.name ?? "").padEnd(nameW)}  ${String(tool.section ?? "")}\n`,
      );
    }
    return 0;
  }

  if (subcommand === "check") {
    let registry, updater;
    try {
      registry = await loadRegistry();
      updater = await loadUpdateCheck();
    } catch (error) {
      writeErr(`无法加载 ./lib/: ${String(error?.message ?? error)}\n`);
      return 2;
    }
    if (typeof registry.loadTools !== "function" || typeof updater.checkUpdates !== "function") {
      writeErr("lib/registry.mjs 或 lib/update-check.mjs 未导出所需函数\n");
      return 2;
    }
    const toolsPath = rest.find((a) => !a.startsWith("--"));
    const loadTools = deps.loadTools ?? registry.loadTools;
    const loaded = loadTools(toolsPath);
    const tools = Array.isArray(loaded) ? loaded : [];
    // 真正的只读巡检：checkUpdates 只执行 updateCmd（npm outdated / pip list
    // --outdated / git fetch --dry-run），失败标 unknown，绝不升级。
    // deps.exec 注入桩让测试不发真实网络命令。
    const report = await updater.checkUpdates(tools, { exec: deps.exec });
    write(formatCheckReport(report));
    // 漂移尾段：复用 findDrift，只读、不写入。注册表读不到时静默跳过（fail-open）。
    if (typeof registry.findDrift === "function") {
      const drift = registry.findDrift(tools, readRegistryText(deps));
      write(formatDriftReport(drift));
    }
    return 0;
  }

  if (subcommand === "sync") {
    let registry;
    try {
      registry = await loadRegistry();
    } catch (error) {
      writeErr(`无法加载 ./lib/registry.mjs: ${String(error?.message ?? error)}\n`);
      return 2;
    }
    if (typeof registry.findDrift !== "function" || typeof registry.applyDrift !== "function" || typeof registry.loadTools !== "function") {
      writeErr("lib/registry.mjs 缺少 findDrift/applyDrift/loadTools 导出\n");
      return 2;
    }
    const apply = rest.includes("--apply");
    const toolsPath = rest.find((a) => !a.startsWith("--"));
    // 读写必须同一来源：位置参数优先，其次 deps.toolsPath，最后 registry 默认路径。
    // 否则 `sync --apply <自定义路径>` 会读 A 写 B（read from argv, write to deps）。
    const effectivePath = toolsPath ?? deps.toolsPath;
    const loadTools = deps.loadTools ?? registry.loadTools;
    const loaded = loadTools(effectivePath);
    const tools = Array.isArray(loaded) ? loaded : [];
    const drift = registry.findDrift(tools, readRegistryText(deps));
    write(formatDriftReport(drift));
    if (apply) {
      const { added } = registry.applyDrift(tools, drift, effectivePath);
      write(`已补入 ${added} 条 needsEnrichment 占位条目（仅名字/分节，字段待人工补全）。\n`);
    } else {
      write("（只读模式；加 --apply 才写入占位条目。）\n");
    }
    return 0;
  }

  if (subcommand === "add") {
    let registry;
    try {
      registry = await loadRegistry();
    } catch (error) {
      writeErr(`无法加载 ./lib/registry.mjs: ${String(error?.message ?? error)}\n`);
      return 2;
    }
    if (typeof registry.addTool !== "function" || typeof registry.loadTools !== "function") {
      writeErr("lib/registry.mjs 缺少 addTool/loadTools 导出\n");
      return 2;
    }
    const flags = {};
    let positionalPath;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a.startsWith("--") && i + 1 < rest.length) {
        // --flag value 成对出现，value 不是路径，直接跳过。
        flags[a.slice(2)] = rest[++i];
      } else if (!a.startsWith("--")) {
        // 位置参数（未被 --flag 消费）才是自定义 tools.json 路径。
        positionalPath = a;
      }
    }
    // 与 sync 一致：读写同一来源，避免读 A 写 B。
    const effectivePath = positionalPath ?? deps.toolsPath;
    const loadTools = deps.loadTools ?? registry.loadTools;
    const loaded = loadTools(effectivePath);
    const tools = Array.isArray(loaded) ? loaded : [];
    try {
      const next = registry.addTool(tools, flags, effectivePath);
      write(`已登记：${flags.id}（共 ${next.length} 条）。\n`);
      return 0;
    } catch (error) {
      writeErr(`add 失败：${String(error?.message ?? error)}\n`);
      return 1;
    }
  }

  if (subcommand === "bump") {
    let registry;
    try {
      registry = await loadRegistry();
    } catch (error) {
      writeErr(`无法加载 ./lib/registry.mjs: ${String(error?.message ?? error)}\n`);
      return 2;
    }
    if (typeof registry.bumpVersion !== "function" || typeof registry.loadTools !== "function") {
      writeErr("lib/registry.mjs 缺少 bumpVersion/loadTools 导出\n");
      return 2;
    }
    // --apply 是布尔开关；--id/--version 成对取值；未消费的位置参数才是自定义路径。
    const flags = {};
    let positionalPath;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--apply") { flags.apply = true; continue; }
      if (a.startsWith("--") && i + 1 < rest.length) {
        flags[a.slice(2)] = rest[++i];
      } else if (!a.startsWith("--")) {
        positionalPath = a;
      }
    }
    const id = String(flags.id ?? "").trim();
    const version = String(flags.version ?? "").trim();
    if (!id || !version) {
      writeErr("bump 需要 --id X 与 --version V\n");
      return 1;
    }
    // 读写同源：位置参数优先，其次 deps.toolsPath，最后 registry 默认路径。
    const effectivePath = positionalPath ?? deps.toolsPath;
    const loadTools = deps.loadTools ?? registry.loadTools;
    const loaded = loadTools(effectivePath);
    const tools = Array.isArray(loaded) ? loaded : [];
    const apply = flags.apply === true;
    try {
      if (!apply) {
        // 默认 dry-run：只读预览，绝不写盘。
        const found = tools.find((t) => String(t?.id) === id);
        if (!found) {
          writeErr(`bump 失败：未找到 id: ${id}\n`);
          return 1;
        }
        write(`${id}: ${String(found?.version ?? "")} → ${version}  (dry-run)\n`);
        write("（只读预览；加 --apply 才写入 tools.json。）\n");
        return 0;
      }
      const res = registry.bumpVersion(tools, { id, version }, effectivePath);
      write(`${id}: ${res.previousVersion} → ${res.nextVersion}  (applied)\n`);
      write("已回填 version；仅改版本字段，补丁/来源等其余字段原样保留。\n");
      return 0;
    } catch (error) {
      writeErr(`bump 失败：${String(error?.message ?? error)}\n`);
      return 1;
    }
  }

  writeErr(`未知子命令: ${subcommand}\n\n${HELP}`);
  return 1;
}

// 仅 CLI 直接运行时执行；被测试 import 时不触发，便于注入 argv/deps。
const isMain =
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const exitCode = await main();
  process.exitCode = exitCode;
}
