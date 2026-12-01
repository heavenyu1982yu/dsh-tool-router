// dsh-tool-router 更新巡检模块：只跑只读检查命令，生成「当前版→最新版→是否需重放补丁」报告。
// 零 DSH 依赖，只用 node 内置模块。
// 红线：这里绝不执行任何升级/安装/pull --update；升级与否由用户逐项拍板。
import { execFile as execFileCb } from 'node:child_process';

const DEFAULT_TIMEOUT_MS = 15_000;

export function runCommand(command, timeoutMs) {
  return new Promise((resolve, reject) => {
    // shell:true 让整条命令经系统 shell 执行（Windows 下 npm/pip 是 .cmd shim）。
    // 命令来自本机 tools.json（用户自维护的注册表），非外部不可信输入。
    execFileCb(command, [], { shell: true, timeout: timeoutMs, encoding: 'utf8' },
      (err, stdout, stderr) => {
        // 非零退出码 ≠ 读不到结果：npm outdated 发现过期包时以 exit 1 表达状态，
        // 但 stdout 仍是合法 JSON。有 stdout 就按"读到结果"处理，避免把有更新的
        // 工具误标成 unknown（假 unknown 与假绿一样不可信）。真正失败（网络/权限/
        // 超时）时 stdout 为空，仍照常 reject 交给上层标 unknown。
        if (err && !(stdout && String(stdout).trim())) return reject(err);
        resolve({ stdout: stdout || '', stderr: stderr || '' });
      });
  });
}

function normalizeVersion(v) {
  if (v == null) return null;
  const m = String(v).trim().match(/^v?(\d+(?:\.\d+)*)/);
  return m ? m[1].split('.').map(Number) : null;
}

// a > b 返回 1，a < b 返回 -1，相等返回 0，无法比较返回 null。
function compareVersion(a, b) {
  const va = normalizeVersion(a);
  const vb = normalizeVersion(b);
  if (!va || !vb) return null;
  const len = Math.max(va.length, vb.length);
  for (let i = 0; i < len; i++) {
    const x = va[i] || 0;
    const y = vb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

function extractNpmPkg(command) {
  const tokens = command.trim().split(/\s+/);
  const idx = tokens.findIndex((t) => t === 'outdated');
  for (let i = idx + 1; i < tokens.length; i++) {
    if (tokens[i] && !tokens[i].startsWith('-')) return tokens[i];
  }
  return null;
}

function inferPipName(tool) {
  const id = String(tool?.id ?? '');
  let name = id.replace(/^mcp__/, '').replace(/__\*$/, '');
  if (name === 'serena') name = 'serena-agent';
  return name;
}

// 按命令类型解析「最新版」。解析不出来返回 null（→ status unknown，不猜）。
function parseLatest(tool, command, stdout) {
  const cmd = command.trim();
  try {
    if (cmd.startsWith('npm outdated')) {
      const obj = JSON.parse(stdout);
      const pkg = extractNpmPkg(cmd);
      const hit = pkg && obj[pkg];
      return hit && hit.latest ? hit.latest : null;
    }
    if (cmd.startsWith('pip list --outdated')) {
      const arr = JSON.parse(stdout);
      if (!Array.isArray(arr)) return null;
      const wanted = inferPipName(tool).toLowerCase();
      const hit = arr.find((x) => String(x?.name || '').toLowerCase() === wanted);
      return hit && hit.latest_version ? hit.latest_version : null;
    }
    if (cmd.startsWith('git -C')) {
      // fetch --dry-run 输出形如：* [new tag] v6.13.0 -> v6.13.0
      // 归一化为不带 v 前缀，与 tools.json 的 version 字段约定一致
      const tags = [...stdout.matchAll(/\[new tag\]\s*(v?[\d.]+)/g)].map((m) => m[1].replace(/^v/, ''));
      if (!tags.length) return tool?.version ?? null; // 没有新 tag = 与当前一致
      return tags.sort((a, b) => (compareVersion(b, a) ?? 0))[0];
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 巡检工具更新（只读）。
 * @param {Array} tools tools.json 的工具条目
 * @param {Object} opts { dryRun=true, timeoutMs=15000, exec=runCommand }
 *   - dryRun 仅为接口保留：无论 true/false 都只跑只读命令，绝不升级。
 *   - exec 可注入桩函数用于测试（不真跑命令）。
 * @returns {Promise<Array<{id,name,current,latest,change,needsPatch,status,error}>>}
 */
export async function checkUpdates(tools, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS;
  const exec = typeof opts.exec === 'function' ? opts.exec : runCommand;
  const dryRun = opts.dryRun !== false;
  void dryRun; // 只读是硬约束，dryRun 取值不改变行为
  const list = Array.isArray(tools) ? tools : [];

  // 逐条 catch + Promise.all：单条失败不阻塞其他项。
  return Promise.all(list.map(async (tool) => {
    const base = {
      id: String(tool?.id ?? ''),
      name: String(tool?.name ?? ''),
      current: tool?.version ?? null,
      latest: null,
      change: null,
      needsPatch: !!(tool?.patches && String(tool.patches).length),
      status: 'unknown',
      error: null,
    };
    const command = typeof tool?.updateCmd === 'string' ? tool.updateCmd.trim() : '';
    if (!command) {
      return { ...base, error: 'no updateCmd (no standard read-only check)' };
    }
    try {
      const { stdout } = await exec(command, timeoutMs);
      const latest = parseLatest(tool, command, stdout);
      if (!latest) {
        return { ...base, error: 'latest version not found in check output' };
      }
      const cmp = compareVersion(base.current, latest);
      base.latest = latest;
      if (cmp == null) {
        return { ...base, error: 'version not comparable' };
      }
      // compareVersion(current, latest): current < latest → -1 表示有新版本可用
      base.status = cmp < 0 ? 'outdated' : 'current';
      if (cmp < 0) base.change = `${base.current ?? '?'} → ${latest}`;
      return base;
    } catch (err) {
      return { ...base, error: String(err?.message || err) };
    }
  }));
}
