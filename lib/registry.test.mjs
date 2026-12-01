import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTools, toCandidates, searchTools, getTool, parseRegistrySections, findDrift, addTool, applyDrift, bumpVersion } from './registry.mjs';
import { checkUpdates, runCommand } from './update-check.mjs';
import fs from 'node:fs';
import os from 'node:os';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOLS_JSON = path.resolve(HERE, '..', 'data', 'tools.json');

test('loadTools 读取真实 tools.json，≥15 条且四节齐全', () => {
  const tools = loadTools(TOOLS_JSON);
  assert.ok(tools.length >= 15, `期望 ≥15 条，实际 ${tools.length}`);
  const sections = new Set(tools.map((t) => t.section));
  for (const s of ['mcp', 'cli', 'service', 'cloud']) {
    assert.ok(sections.has(s), `缺少 section: ${s}`);
  }
  // 每条必须有 schema 要求的字段
  for (const t of tools) {
    for (const k of ['id', 'name', 'section', 'role', 'entry', 'config', 'version', 'verify', 'updateCmd', 'patches', 'source']) {
      assert.ok(Object.hasOwn(t, k), `${t.id} 缺字段 ${k}`);
    }
  }
});

test('loadTools 文件缺失时 fail-open 返回 []', () => {
  assert.deepEqual(loadTools(path.resolve(HERE, 'no-such-file.json')), []);
});

test('toCandidates 输出 kind=tool 且 description ≤500', () => {
  const tools = loadTools(TOOLS_JSON);
  const candidates = toCandidates(tools);
  assert.equal(candidates.length, tools.length);
  for (const c of candidates) {
    assert.equal(c.kind, 'tool');
    assert.ok(c.description.length <= 500);
    assert.ok(typeof c.id === 'string' && typeof c.name === 'string');
  }
});

test('searchTools 命中与 getTool 精确取回', () => {
  const tools = loadTools(TOOLS_JSON);
  const hit = searchTools(tools, 'codegraph');
  assert.ok(hit.length >= 1, '应命中 codegraph 条目');
  assert.ok(hit.some((t) => t.id === 'mcp__codegraph__*'));
  assert.ok(getTool(tools, 'mcp__codegraph__*'));
  assert.equal(getTool(tools, 'mcp__codegraph__*').version, '1.6.4');
  assert.equal(getTool(tools, 'not-exist'), null);
  assert.deepEqual(searchTools(tools, ''), []);
});

test('checkUpdates: 无 updateCmd → unknown，不抛错', async () => {
  const report = await checkUpdates(
    [{ id: 'x', name: 'X', version: '1.0.0' }],
    { exec: async () => ({ stdout: '' }) },
  );
  assert.equal(report.length, 1);
  assert.equal(report[0].status, 'unknown');
  assert.ok(report[0].error);
});

test('checkUpdates: npm outdated 解析出 outdated/change', async () => {
  const tool = {
    id: 'mcp__codegraph__*', name: 'codegraph', section: 'mcp', version: '1.6.4',
    updateCmd: 'npm outdated -g @colbymchenry/codegraph --json',
  };
  const exec = async (cmd) => {
    assert.match(cmd, /^npm outdated/);
    return { stdout: JSON.stringify({ '@colbymchenry/codegraph': { current: '1.6.4', latest: '1.7.0' } }) };
  };
  const [r] = await checkUpdates([tool], { exec });
  assert.equal(r.status, 'outdated');
  assert.equal(r.latest, '1.7.0');
  assert.equal(r.change, '1.6.4 → 1.7.0');
});

test('checkUpdates: 版本相同 → current', async () => {
  const tool = {
    id: 'm', name: 'm', version: '1.6.4',
    updateCmd: 'npm outdated -g @colbymchenry/codegraph --json',
  };
  const [r] = await checkUpdates([tool], {
    exec: async () => ({ stdout: JSON.stringify({ '@colbymchenry/codegraph': { latest: '1.6.4' } }) }),
  });
  assert.equal(r.status, 'current');
});

test('checkUpdates: patches 非空 → needsPatch=true；命令抛错 → unknown 且不阻塞其他项', async () => {
  const tools = [
    { id: 'a', name: 'A', version: '1.0.0', updateCmd: 'npm outdated -g a --json', patches: '升级后需重放本地补丁' },
    { id: 'b', name: 'B', version: '2.0.0', updateCmd: 'npm outdated -g b --json' },
    { id: 'c', name: 'C', version: '3.0.0', updateCmd: 'npm outdated -g c --json' },
  ];
  const exec = async (cmd) => {
    if (cmd.includes(' b ')) throw new Error('network down');
    return { stdout: JSON.stringify({ a: { latest: '1.1.0' }, c: { latest: '3.0.0' } }) };
  };
  const report = await checkUpdates(tools, { exec });
  assert.equal(report[0].needsPatch, true);
  assert.equal(report[0].status, 'outdated');
  assert.equal(report[1].status, 'unknown');
  assert.match(report[1].error, /network down/);
  assert.equal(report[2].status, 'current');
  assert.equal(report[2].needsPatch, false);
});

test('checkUpdates: 只跑只读命令，dryRun 取值不改变"不升级"行为', async () => {
  const tool = {
    id: 'g', name: 'g', version: '6.12.0',
    updateCmd: 'git -C D:/TrendRadar fetch --dry-run',
  };
  const calls = [];
  const exec = async (cmd) => {
    calls.push(cmd);
    return { stdout: 'From https://x\n * [new tag]         v6.13.0 -> v6.13.0\n' };
  };
  const [r1] = await checkUpdates([tool], { exec, dryRun: true });
  const [r2] = await checkUpdates([tool], { exec, dryRun: false });
  assert.equal(r1.status, 'outdated');
  assert.equal(r1.latest, '6.13.0');
  assert.equal(r2.status, r1.status);
  assert.ok(calls.every((c) => /^git -C .* fetch --dry-run$/.test(c)), '只应执行只读 fetch --dry-run');
  assert.ok(calls.every((c) => !/pull|install|upgrade/.test(c)));
});

test('runCommand: 非零退出码但 stdout 有内容 → 不 reject（npm outdated 用 exit 1 表状态）', async () => {
  // 直接测命令执行层，不绕 parseLatest 的命令类型分派。只读、无网络、无副作用。
  const { stdout } = await runCommand(
    `node -e "process.stdout.write('OK');process.exit(1)"`,
    15000,
  );
  assert.equal(stdout, 'OK');
});

// ── 新装工具登记（方案②）──────────────────────────────────────────

test('parseRegistrySections: 只认一二三四节，跳过说明行/维护记录/追加段', () => {
  const text = [
    '# 本机工具注册表',
    '## 一、MCP 工具（会话内直接调用）',
    '- mcp__foo__* · 某工具 · 连接配置',
    '- mcp__weknora 以外的 docker 服务一律经 docker CLI', // 规则说明行
    '## 二、CLI 工具（shim）',
    '- trendradar(.cmd) · 热点新闻',
    '## 三、本机常驻服务（端口）',
    '- 127.0.0.1:1933 OpenViking · 记忆后端',
    '## 四、云端 API（key 在凭据）',
    '- Decision API · https://decision.example/v1',
    '## 五、维护记录',
    '- 2026-12-01 建表', // 不应解析
    '## CLI 工具（追加 2026-11-02）',
    '- blender · 3D 建模', // 无中文序号标题，不应解析
    '## 参考库 / 库依赖（追加）',
    '- gstack · 参考库', // 不应解析
  ].join('\n');
  assert.deepEqual(parseRegistrySections(text), [
    { name: 'mcp__foo__*', section: 'mcp' },
    { name: 'trendradar(.cmd)', section: 'cli' },
    { name: '127.0.0.1:1933', section: 'service' },
    { name: 'Decision', section: 'cloud' },
  ]);
});

test('findDrift: 同节归一化命中不算缺口，重复缺口只报一次，跨节同名不算命中', () => {
  const tools = [
    { id: 'mcp__foo__*', name: 'mcp__foo__*', section: 'mcp' },
    { id: 'trendradar', name: 'trendradar(.cmd)', section: 'cli' }, // name 命中
    { id: 'mcp__bar__*', name: 'mcp__bar__*', section: 'cloud' }, // 跨节，不算命中
  ];
  const text = [
    '## 一、MCP 工具',
    '- mcp__foo__* · 已有',
    '- mcp__bar__* · 缺口',
    '- mcp__bar__* · 重复缺口', // 去重
    '## 二、CLI 工具',
    '- trendradar(.cmd) · 已有（靠 name 命中）',
    '- newcli(.cmd) · 缺口',
  ].join('\n');
  const drift = findDrift(tools, text);
  assert.equal(drift.registryCount, 5);
  assert.equal(drift.toolCount, 3);
  assert.deepEqual(drift.missing, [
    { id: 'mcp__bar__*', name: 'mcp__bar__*', section: 'mcp' },
    { id: 'newcli(.cmd)', name: 'newcli(.cmd)', section: 'cli' },
  ]);
});

test('addTool: 必填校验/非法 kind/非法 section/id 去重，写入临时文件且 2 空格缩进', () => {
  const tmp = path.join(os.tmpdir(), `dsh-tr-add-${process.pid}.json`);
  fs.writeFileSync(tmp, '[]', 'utf8');
  try {
    const base = [{ id: 'a', name: 'A', section: 'cli' }];
    assert.throws(() => addTool(base, { id: '', name: 'X', kind: 'tool', section: 'cli' }, tmp), /id 与 name/);
    assert.throws(() => addTool(base, { id: 'x', name: 'X', kind: 'bad', section: 'cli' }, tmp), /kind/);
    assert.throws(() => addTool(base, { id: 'x', name: 'X', kind: 'tool', section: 'bad' }, tmp), /section/);
    assert.throws(() => addTool(base, { id: 'a', name: 'A', kind: 'tool', section: 'cli' }, tmp), /已存在/);
    const next = addTool(base, { id: 'x', name: 'X', kind: 'tool', section: 'mcp' }, tmp);
    assert.equal(next.length, 2);
    assert.equal(next[1].needsEnrichment, true); // 没给 description/entry → 待补全
    assert.equal(next[1].source, 'add');
    const raw = fs.readFileSync(tmp, 'utf8');
    assert.ok(raw.includes('\n  {'), '2 空格缩进');
    assert.ok(raw.endsWith('\n'), '末尾换行');
    assert.deepEqual(JSON.parse(raw), next);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
});

test('applyDrift: 占位条目只填真实名字/分节，其余留空 + needsEnrichment=true，按 id 去重', () => {
  const tmp = path.join(os.tmpdir(), `dsh-tr-drift-${process.pid}.json`);
  fs.writeFileSync(tmp, '[]', 'utf8');
  try {
    const base = [{ id: 'a', name: 'A', section: 'cli' }];
    const drift = { missing: [
      { id: 'b', name: 'B', section: 'mcp' },
      { id: 'a', name: 'A', section: 'cli' }, // 已存在，跳过
      { id: 'b', name: 'B', section: 'mcp' }, // 重复，跳过
    ] };
    const res = applyDrift(base, drift, tmp);
    assert.equal(res.added, 1);
    assert.equal(res.tools.length, 2);
    const added = res.tools[1];
    assert.equal(added.id, 'b');
    assert.equal(added.name, 'B');
    assert.equal(added.kind, 'tool');
    assert.equal(added.section, 'mcp');
    assert.equal(added.description, '', '不编造 description');
    assert.equal(added.entry, '', '不编造 entry');
    assert.equal(added.version, '', '不编造 version');
    assert.equal(added.needsEnrichment, true);
    assert.equal(added.source, 'registry-sync');
    assert.deepEqual(JSON.parse(fs.readFileSync(tmp, 'utf8')), res.tools);
    // added=0 时不写盘（原文件内容不变）
    fs.writeFileSync(tmp, 'KEEP', 'utf8');
    const none = applyDrift(base, { missing: [{ id: 'a', name: 'A', section: 'cli' }] }, tmp);
    assert.equal(none.added, 0);
    assert.equal(fs.readFileSync(tmp, 'utf8'), 'KEEP');
  } finally {
    fs.rmSync(tmp, { force: true });
  }
});

// ── M9 返修：schema 不变量 + 占位补全闭环 ─────────────────────────────

const REQUIRED_FIELDS = [
  'id', 'name', 'section', 'role', 'entry', 'config', 'version',
  'verify', 'updateCmd', 'patches', 'source', 'kind', 'description', 'needsEnrichment',
];

test('FIX-2: addTool/applyDrift 产物字段齐全（写完读回），role 与 description 同步且非空', () => {
  const tmp = path.join(os.tmpdir(), `dsh-tr-schema-${process.pid}.json`);
  fs.writeFileSync(tmp, '[]', 'utf8');
  try {
    // addTool：完整字段工具，写完从磁盘读回，断言与真实 tools.json 同 schema。
    const withDesc = addTool([], {
      id: 'full', name: 'Full', kind: 'tool', section: 'cli',
      description: '做某事的说明', entry: 'fullcli', version: '1.0.0',
    }, tmp);
    const readBackAdd = loadTools(tmp);
    assert.deepEqual(readBackAdd, withDesc);
    for (const k of REQUIRED_FIELDS) {
      assert.ok(Object.hasOwn(readBackAdd[0], k), `addTool 产物缺字段 ${k}`);
    }
    assert.equal(readBackAdd[0].role, '做某事的说明', 'role 必须等于 description');
    assert.ok(readBackAdd[0].role.length > 0, 'role 非空，否则 toCandidates 描述为空、路由失效');
    assert.equal(readBackAdd[0].needsEnrichment, false);
    assert.ok(
      toCandidates(readBackAdd)[0].description.includes('做某事的说明'),
      '进候选池后描述非空（toCandidates 读 role）',
    );

    // applyDrift：占位条目同样字段齐全，未知字段留空不编造。
    fs.writeFileSync(tmp, '[]', 'utf8');
    const { tools: withDrift } = applyDrift([], {
      missing: [{ id: 'ph', name: '占位', section: 'cloud' }],
    }, tmp);
    const readBackDrift = loadTools(tmp);
    assert.deepEqual(readBackDrift, withDrift);
    for (const k of REQUIRED_FIELDS) {
      assert.ok(Object.hasOwn(readBackDrift[0], k), `applyDrift 产物缺字段 ${k}`);
    }
    assert.equal(readBackDrift[0].source, 'registry-sync');
    assert.equal(readBackDrift[0].needsEnrichment, true);
    assert.equal(readBackDrift[0].role, '', '占位不编造描述');
  } finally {
    fs.rmSync(tmp, { force: true });
  }
});

test('FIX-1: 占位可被 add 补全且 needsEnrichment 消失并保留 source；真实条目仍拒绝覆盖', () => {
  const tmp = path.join(os.tmpdir(), `dsh-tr-enrich-${process.pid}.json`);
  fs.writeFileSync(tmp, '[]', 'utf8');
  try {
    const seeded = applyDrift([], {
      missing: [{ id: 'ph', name: '占位', section: 'cloud' }],
    }, tmp).tools;
    assert.equal(seeded[0].needsEnrichment, true);

    // 补全占位：新字段覆盖，标记消失，来源保留。
    const done = addTool(seeded, {
      id: 'ph', name: '已补全', kind: 'tool', section: 'cloud',
      description: '真实描述', entry: 'phcli',
    }, tmp);
    assert.equal(done.length, 1, '补占位不新增条目');
    assert.equal(done[0].needsEnrichment, false, '补全后标记消失');
    assert.equal(done[0].source, 'registry-sync', '保留注册表来源标记');
    assert.equal(done[0].name, '已补全', '新字段覆盖占位');
    assert.equal(done[0].role, '真实描述');
    assert.deepEqual(loadTools(tmp), done, '补全结果正确落盘');

    // 补全后该 id 变真实条目，再次 add 必须拒绝。
    assert.throws(
      () => addTool(done, { id: 'ph', name: 'X', kind: 'tool', section: 'cloud' }, tmp),
      /真实条目，拒绝覆盖/,
    );
    // 一开始就是真实条目的，无条件拒绝覆盖。
    const real = [{ id: 'real', name: 'Real', section: 'mcp', role: 'r', needsEnrichment: false }];
    assert.throws(
      () => addTool(real, { id: 'real', name: 'X', kind: 'tool', section: 'mcp' }, tmp),
      /真实条目，拒绝覆盖/,
    );
  } finally {
    fs.rmSync(tmp, { force: true });
  }
});

// ── 升级后回填 version（bump）────────────────────────────────────────

function fixtureTool() {
  // 含补丁/来源/全部可选字段，验证 bump 只碰 version。
  return {
    id: 'mcp__demo__*', name: 'demo', section: 'mcp', kind: 'tool',
    role: '角色', description: '角色', entry: 'demo-entry', config: 'cfg',
    version: '1.0.0', verify: 'ver', updateCmd: 'git -C D:/demo fetch --dry-run',
    patches: '升级后需重放 LOCAL-PATCHES', needsPatch: true,
    source: 'TOOL-REGISTRY.md:9', needsEnrichment: false,
    extraField: { keep: true },
  };
}

test('bumpVersion: 只改 version，其余字段逐字段原样保留（含 patches/needsPatch/source）', () => {
  const tmp = path.join(os.tmpdir(), `dsh-tr-bump-${process.pid}.json`);
  const original = fixtureTool();
  fs.writeFileSync(tmp, JSON.stringify([original]), 'utf8');
  try {
    const res = bumpVersion([original], { id: 'mcp__demo__*', version: 'v2.3.1-alpha' }, tmp);
    assert.equal(res.previousVersion, '1.0.0');
    assert.equal(res.nextVersion, 'v2.3.1-alpha');
    assert.equal(res.tool.version, 'v2.3.1-alpha');
    assert.equal(res.tools.length, 1);
    // 逐字段断言：除 version 外全部 deepEqual 原值。
    for (const k of Object.keys(original)) {
      if (k === 'version') continue;
      assert.deepEqual(res.tool[k], original[k], `字段 ${k} 不应被 bump 改动`);
    }
    // 未修改调用方传入的数组/对象（fail-fast、不就地改）。
    assert.equal(original.version, '1.0.0', '传入对象不应被就地修改');
    // 落盘：2 空格缩进 + 末尾换行 + 读回一致。
    const raw = fs.readFileSync(tmp, 'utf8');
    assert.ok(raw.includes('\n  {'), '2 空格缩进');
    assert.ok(raw.endsWith('\n'), '末尾换行');
    assert.deepEqual(JSON.parse(raw), res.tools);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
});

test('bumpVersion: id 不存在/空 version 抛错且不写盘；自定义 filePath 生效', () => {
  const tmp = path.join(os.tmpdir(), `dsh-tr-bump-err-${process.pid}.json`);
  fs.writeFileSync(tmp, 'KEEP', 'utf8');
  try {
    const base = [fixtureTool()];
    assert.throws(() => bumpVersion(base, { id: 'not-exist', version: '2' }, tmp), /not-exist/);
    assert.throws(() => bumpVersion(base, { id: 'mcp__demo__*', version: '' }, tmp), /非空 version/);
    assert.equal(fs.readFileSync(tmp, 'utf8'), 'KEEP', '失败不写盘');
    // 自定义 filePath：真实写入发生在传入的 tmp，而非默认 data/tools.json。
    bumpVersion(base, { id: 'mcp__demo__*', version: '6.13.0' }, tmp);
    assert.equal(JSON.parse(fs.readFileSync(tmp, 'utf8'))[0].version, '6.13.0');
    assert.equal(base[0].version, '1.0.0');
  } finally {
    fs.rmSync(tmp, { force: true });
  }
});
