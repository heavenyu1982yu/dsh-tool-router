// CLI 入口级测试：check 必须调用 lib/update-check.mjs 的 checkUpdates 做真实只读巡检，
// 而不是读 tools.json 里不存在的 latest 字段制造全绿假报告。
// exec 全部注入桩，不发任何真实网络/系统命令。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { main, formatCheckReport, formatDriftReport } from "./index.mjs";

// FIX-3: sync --apply / add 的读与写必须命中同一路径。
// deps.toolsPath 故意指向 B，位置参数指向 A；若读写不同源，B 会被改写或 A 读不到。
test('FIX-3: sync --apply 与 add 带自定义路径时读写同源，不读 A 写 B', async () => {
  const pathA = path.join(os.tmpdir(), `dsh-tr-sameA-${process.pid}.json`);
  const pathB = path.join(os.tmpdir(), `dsh-tr-sameB-${process.pid}.json`);
  const NL = String.fromCharCode(10);
  fs.writeFileSync(pathA, '[]', 'utf8');
  fs.writeFileSync(pathB, 'KEEP-B', 'utf8');
  try {
    const reg = ['## 一、MCP 工具', '- newtool · 新工具'].join(NL);
    const out = [];
    const code = await main(['node', 'index.mjs', 'sync', '--apply', pathA], {
      write: (s) => out.push(s),
      registryText: reg,
      toolsPath: pathB,
    });
    assert.equal(code, 0, out.join(''));
    const written = JSON.parse(fs.readFileSync(pathA, 'utf8'));
    assert.equal(written.length, 1, '占位写入位置参数 pathA');
    assert.equal(written[0].id, 'newtool');
    assert.equal(fs.readFileSync(pathB, 'utf8'), 'KEEP-B', 'deps.toolsPath 指向的 B 不应被写');

    fs.writeFileSync(pathA, '[]', 'utf8');
    const out2 = [];
    const code2 = await main(['node', 'index.mjs', 'add', '--id', 'nt', '--name', 'NT', '--kind', 'tool', '--section', 'mcp', pathA], {
      write: (s) => out2.push(s),
      toolsPath: pathB,
    });
    assert.equal(code2, 0, out2.join(''));
    assert.equal(JSON.parse(fs.readFileSync(pathA, 'utf8')).length, 1, 'add 写入位置参数 pathA');
    assert.equal(fs.readFileSync(pathB, 'utf8'), 'KEEP-B', 'add 不应写 B');
  } finally {
    fs.rmSync(pathA, { force: true });
    fs.rmSync(pathB, { force: true });
  }
});

test("CLI check: 触发真实 checkUpdates，只读命令+失败标 unknown+needsPatch 输出", async () => {
  const tools = [
    { id: "a", name: "A", section: "cli", version: "1.0.0", updateCmd: "npm outdated -g a --json", patches: "升级后需重放补丁" },
    { id: "b", name: "B", section: "cli", version: "2.0.0", updateCmd: "npm outdated -g b --json" },
    { id: "e", name: "E", section: "cli", version: "3.0.0", updateCmd: "npm outdated -g e --json" },
    { id: "g", name: "G", section: "service", version: "6.12.0", updateCmd: "git -C D:/tmp/x fetch --dry-run" },
    { id: "d", name: "D", section: "cloud", version: null, updateCmd: null },
  ];
  const calls = [];
  const exec = async (cmd) => {
    calls.push(cmd);
    if (cmd.includes(" -g b ")) throw new Error("network down");
    if (cmd.startsWith("git -C")) {
      return { stdout: "From https://x\n * [new tag]         v6.13.0 -> v6.13.0\n" };
    }
    const name = cmd.match(/ -g (\S+) /)[1];
    return { stdout: JSON.stringify({ [name]: { latest: name === "a" ? "1.2.0" : "3.0.0" } }) };
  };
  const out = [];
  const err = [];
  const code = await main(["node", "index.mjs", "check", "fake-tools.json"], {
    write: (s) => out.push(s),
    writeErr: (s) => err.push(s),
    loadTools: () => tools,
    exec,
  });
  const text = out.join("");

  assert.equal(code, 0, `check 应正常返回 0，stderr=${err.join("")}`);
  // 证据 1：exec 被真实调用 → check 走的是 checkUpdates，不是 summarizeUpdates 假绿
  assert.equal(calls.length, 4, `a/b/e/g 各有 updateCmd，应触发 4 次只读巡检；实际 ${calls.length}`);
  // 证据 2：只跑只读命令，绝不升级
  assert.ok(calls.every((c) => /^(npm outdated|git -C .* fetch --dry-run)/.test(c)), `发现非只读命令: ${calls.join(" | ")}`);
  assert.ok(calls.every((c) => !/install|upgrade|\bpull\b/.test(c)), "check 绝不能执行升级/安装命令");
  // 证据 3：真实判定落地
  assert.match(text, /a: 1\.0\.0 → 1\.2\.0  \[outdated\] \[needsPatch\]/);
  assert.match(text, /b: 2\.0\.0 → unknown  \[unknown\].*network down/);
  assert.match(text, /e: 3\.0\.0 → 3\.0\.0  \[current\]/);
  assert.match(text, /g: 6\.12\.0 → 6\.13\.0  \[outdated\]/);
  assert.match(text, /d: unknown → unknown  \[unknown\].*no updateCmd/);
  assert.match(text, /本命令不执行任何升级/);
  assert.equal(err.length, 0);
});

test("formatCheckReport: unknown 如实打印，不伪装 [ok]（假绿回归）", () => {
  const text = formatCheckReport([
    { id: "x", current: "1.0.0", latest: "unknown", status: "unknown", needsPatch: false, error: "network down" },
    { id: "y", current: "1.0.0", latest: "1.0.0", status: "current", needsPatch: false },
  ]);
  assert.match(text, /x: 1\.0\.0 → unknown  \[unknown\]/);
  assert.doesNotMatch(text, /x: .*\[ok\]/);
  assert.match(text, /y: 1\.0\.0 → 1\.0\.0  \[current\]/);
});

// ── 新装工具登记 CLI（方案②）────────────────────────────────────────

const REGISTRY_TEXT = [
  '## 一、MCP 工具',
  '- mcp__foo__* · 已有',
  '- mcp__bar__* · 缺口',
  '## 二、CLI 工具',
  '- newcli(.cmd) · 缺口',
].join('\n');

test('CLI sync 只读：打印缺口但不写盘，退出 0', async () => {
  const out = [];
  const err = [];
  const code = await main(['node', 'index.mjs', 'sync'], {
    write: (s) => out.push(s),
    writeErr: (s) => err.push(s),
    loadTools: () => [{ id: 'mcp__foo__*', name: 'mcp__foo__*', section: 'mcp' }],
    registryText: REGISTRY_TEXT,
  });
  const text = out.join('');
  assert.equal(code, 0, `stderr=${err.join('')}`);
  assert.match(text, /注册表有而快照无 2 个工具/);
  assert.match(text, /mcp__bar__\*/);
  assert.match(text, /newcli\(\.cmd\)/);
  assert.match(text, /只读模式/);
  assert.equal(err.length, 0);
});

test('CLI sync --apply：写占位到注入路径，不碰真实 tools.json', async () => {
  const tmp = path.join(os.tmpdir(), `dsh-tr-sync-${process.pid}.json`);
  fs.writeFileSync(tmp, JSON.stringify([{ id: 'mcp__foo__*', section: 'mcp' }]), 'utf8');
  const out = [];
  try {
    const code = await main(['node', 'index.mjs', 'sync', '--apply'], {
      write: (s) => out.push(s),
      loadTools: () => [{ id: 'mcp__foo__*', section: 'mcp' }],
      registryText: REGISTRY_TEXT,
      toolsPath: tmp,
    });
    assert.equal(code, 0);
    assert.match(out.join(''), /已补入 2 条 needsEnrichment 占位条目/);
    const written = JSON.parse(fs.readFileSync(tmp, 'utf8'));
    assert.equal(written.length, 3);
    assert.equal(written[1].needsEnrichment, true);
    assert.equal(written[2].description, '', '不编造 description');
  } finally {
    fs.rmSync(tmp, { force: true });
  }
});

test('CLI add：登记新工具到注入路径，非法 section 报错且不写盘', async () => {
  const tmp = path.join(os.tmpdir(), `dsh-tr-cli-add-${process.pid}.json`);
  fs.writeFileSync(tmp, '[]', 'utf8');
  try {
    const out = [];
    const err = [];
    const code = await main(['node', 'index.mjs', 'add', '--id', 'x', '--name', 'X', '--kind', 'tool', '--section', 'mcp', '--description', 'd', '--entry', 'e'], {
      write: (s) => out.push(s),
      writeErr: (s) => err.push(s),
      loadTools: () => [],
      toolsPath: tmp,
    });
    assert.equal(code, 0, `stderr=${err.join('')}`);
    assert.match(out.join(''), /已登记：x（共 1 条）/);
    const written = JSON.parse(fs.readFileSync(tmp, 'utf8'));
    assert.equal(written[0].id, 'x');
    assert.equal(written[0].needsEnrichment, false, 'description/entry 齐全 → 已补全');

    const err2 = [];
    const code2 = await main(['node', 'index.mjs', 'add', '--id', 'y', '--name', 'Y', '--kind', 'tool', '--section', 'bad'], {
      write: () => {},
      writeErr: (s) => err2.push(s),
      loadTools: () => [],
      toolsPath: tmp,
    });
    assert.equal(code2, 1);
    assert.match(err2.join(''), /add 失败：.*section/);
    assert.equal(JSON.parse(fs.readFileSync(tmp, 'utf8')).length, 1, '失败不写盘');
  } finally {
    fs.rmSync(tmp, { force: true });
  }
});

test('CLI --help 列出全部子命令；check 输出含只读漂移尾段', async () => {
  const out = [];
  await main(['node', 'index.mjs', '--help'], { write: (s) => out.push(s) });
  const help = out.join('');
  for (const cmd of ['tools', 'check', 'sync', 'add', 'bump']) {
    assert.match(help, new RegExp(`node index.mjs ${cmd}`));
  }

  const out2 = [];
  await main(['node', 'index.mjs', 'check', 'fake.json'], {
    write: (s) => out2.push(s),
    loadTools: () => [{ id: 'a', name: 'A', section: 'cli', version: '1.0.0', updateCmd: 'npm outdated -g a --json' }],
    exec: async () => ({ stdout: JSON.stringify({ a: { latest: '1.0.0' } }) }),
    registryText: REGISTRY_TEXT,
  });
  assert.match(out2.join(''), /工具注册表漂移（只读，不自动写入）/);
  assert.match(out2.join(''), /本命令不执行任何升级/);
});

test('formatDriftReport: 无缺口不误报，有缺口如实打印', () => {
  assert.match(formatDriftReport({ missing: [] }), /无漂移/);
  const text = formatDriftReport({ missing: [{ id: 'z', section: 'cloud' }] });
  assert.match(text, /注册表有而快照无 1 个工具/);
  assert.match(text, /z  \[section=cloud\]/);
});

// ── 升级后回填 version 的 CLI（bump）─────────────────────────────────

const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const BUMP_TOOL = { id: 'mcp__trendradar__*', name: 'mcp__trendradar__*', section: 'mcp', version: '6.12.0', patches: '升级后重放补丁' };

test('CLI bump 默认 dry-run：打印 old→new 预览、绝不写盘（sha256 前后一致）', async () => {
  const tmp = path.join(os.tmpdir(), `dsh-tr-cli-bump-dry-${process.pid}.json`);
  fs.writeFileSync(tmp, JSON.stringify([BUMP_TOOL]), 'utf8');
  const before = sha(tmp);
  try {
    const out = [];
    const err = [];
    const code = await main(['node', 'index.mjs', 'bump', '--id', 'mcp__trendradar__*', '--version', '6.13.0', tmp], {
      write: (s) => out.push(s), writeErr: (s) => err.push(s), toolsPath: tmp,
    });
    assert.equal(code, 0, `stderr=${err.join('')}`);
    assert.match(out.join(''), /mcp__trendradar__\*: 6\.12\.0 → 6\.13\.0  \(dry-run\)/);
    assert.match(out.join(''), /只读预览/);
    assert.equal(sha(tmp), before, 'dry-run 绝不写盘');
  } finally {
    fs.rmSync(tmp, { force: true });
  }
});

test('CLI bump --apply：读写同源写注入路径，只改 version；缺参数/找不到 id 退出 1 且不写盘', async () => {
  const tmp = path.join(os.tmpdir(), `dsh-tr-cli-bump-apply-${process.pid}.json`);
  const other = path.join(os.tmpdir(), `dsh-tr-cli-bump-other-${process.pid}.json`);
  fs.writeFileSync(tmp, JSON.stringify([BUMP_TOOL]), 'utf8');
  fs.writeFileSync(other, 'KEEP-OTHER', 'utf8');
  try {
    // --apply：位置参数 tmp 优先于 deps.toolsPath(other)，不读 A 写 B。
    const out = [];
    const code = await main(['node', 'index.mjs', 'bump', '--id', 'mcp__trendradar__*', '--version', '6.13.0', '--apply', tmp], {
      write: (s) => out.push(s), writeErr: () => {}, toolsPath: other,
    });
    assert.equal(code, 0, out.join(''));
    assert.match(out.join(''), /mcp__trendradar__\*: 6\.12\.0 → 6\.13\.0  \(applied\)/);
    const written = JSON.parse(fs.readFileSync(tmp, 'utf8'))[0];
    assert.equal(written.version, '6.13.0');
    assert.equal(written.patches, '升级后重放补丁', '补丁字段保留');
    assert.equal(fs.readFileSync(other, 'utf8'), 'KEEP-OTHER', 'deps.toolsPath 指向的文件不应被写');

    // 缺 --version：退出 1，不写盘。
    const err2 = [];
    const code2 = await main(['node', 'index.mjs', 'bump', '--id', 'mcp__trendradar__*', '--apply', tmp], {
      write: () => {}, writeErr: (s) => err2.push(s), toolsPath: tmp,
    });
    assert.equal(code2, 1);
    assert.match(err2.join(''), /需要 --id .* 与 --version/);

    // 找不到 id：退出 1 且错误含该 id，不写盘。
    const before = sha(tmp);
    const err3 = [];
    const code3 = await main(['node', 'index.mjs', 'bump', '--id', 'not-exist', '--version', '2', '--apply', tmp], {
      write: () => {}, writeErr: (s) => err3.push(s), toolsPath: tmp,
    });
    assert.equal(code3, 1);
    assert.match(err3.join(''), /not-exist/);
    assert.equal(sha(tmp), before, '失败不写盘');

    // 找不到 id（dry-run 分支）：同样退出 1。
    const err4 = [];
    const code4 = await main(['node', 'index.mjs', 'bump', '--id', 'not-exist', '--version', '2', tmp], {
      write: () => {}, writeErr: (s) => err4.push(s), toolsPath: tmp,
    });
    assert.equal(code4, 1);
    assert.match(err4.join(''), /未找到 id/);
  } finally {
    fs.rmSync(tmp, { force: true });
    fs.rmSync(other, { force: true });
  }
});
