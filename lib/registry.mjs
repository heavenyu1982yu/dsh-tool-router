// dsh-tool-router 数据层：从结构化 tools.json 加载工具清单，转换成统一候选池。
// 零 DSH 依赖，只用 node 内置模块。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TOOLS_PATH = path.resolve(HERE, '..', 'data', 'tools.json');

export const VALID_SECTIONS = ['mcp', 'cli', 'service', 'cloud'];

// 文件缺失或 JSON 损坏时 fail-open 返回 []，不抛错。
export function loadTools(filePath = DEFAULT_TOOLS_PATH) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// 把工具条目转换为统一候选池条目（与 skills 候选池同构，便于后续按上下文选工具）。
// description = role + entry，截断到 500 字符。
export function toCandidates(tools) {
  if (!Array.isArray(tools)) return [];
  return tools.map((tool) => {
    const role = typeof tool?.role === 'string' ? tool.role : '';
    const entry = typeof tool?.entry === 'string' ? tool.entry : '';
    return {
      id: String(tool?.id ?? ''),
      name: String(tool?.name ?? ''),
      description: `${role} ${entry}`.replace(/\s+/g, ' ').trim().slice(0, 500),
      kind: 'tool',
    };
  });
}

// 关键词命中：id / name / role / entry / section 任一字段含 query（不区分大小写）。
export function searchTools(tools, query) {
  if (!Array.isArray(tools)) return [];
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return [];
  return tools.filter((tool) => {
    const haystack = [tool?.id, tool?.name, tool?.role, tool?.entry, tool?.section]
      .map((v) => (typeof v === 'string' ? v.toLowerCase() : ''))
      .join(' ');
    return haystack.includes(q);
  });
}

// 按 id 精确取回工具条目，找不到返回 null。
export function getTool(tools, id) {
  if (!Array.isArray(tools)) return null;
  const target = String(id ?? '');
  return tools.find((tool) => String(tool?.id) === target) ?? null;
}

// ── 新装工具登记（方案②）────────────────────────────────────────────
// 红线：TOOL-REGISTRY.md 是「登记入口」，tools.json 是「路由快照」。
// 比对只读；占位条目只填注册表里真实出现过的名字与分节，绝不从 prose
// 编造 description/version/entry —— 未知字段一律留空 + needsEnrichment:true。

const SECTION_BY_ORDINAL = { 一: 'mcp', 二: 'cli', 三: 'service', 四: 'cloud' };
const RULE_LINE = /一律|见 ~\/|以外|不重复登记|维护规则|登记项|只登记/;

// 保守截断：取到第一个全角左括号、间隔号或空白之前。
function shortName(raw) {
  const m = String(raw ?? '').trim().match(/^([^（·\s]+)/);
  return m ? m[1] : '';
}

// 只解析「一/二/三/四」四个分节下以 "- " 开头的条目。
// 维护记录、追加段、参考库段一律不解析——宁可漏报，不可把日期/说明当工具。
export function parseRegistrySections(text) {
  const entries = [];
  let section = null;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const heading = line.match(/^##\s+([一二三四])、/);
    if (heading) {
      section = SECTION_BY_ORDINAL[heading[1]] ?? null;
      continue;
    }
    if (/^##\s+/.test(line)) { section = null; continue; }
    if (!section || !/^-\s+/.test(line)) continue;
    const body = line.replace(/^-\s+/, '');
    if (RULE_LINE.test(body)) continue;
    const name = shortName(body);
    if (name) entries.push({ name, section });
  }
  return entries;
}

// 只读比对：注册表有、快照无 → missing。两边都做 shortName 归一化且限同节，
// 避免 id 命名规范不同（mcp__x__* vs x）或跨节同名造成误判。
export function findDrift(tools, registryText) {
  const list = Array.isArray(tools) ? tools : [];
  const entries = parseRegistrySections(registryText);
  const known = new Set();
  for (const t of list) {
    const sec = String(t?.section ?? '');
    for (const raw of [t?.id, t?.name]) {
      const n = shortName(raw);
      if (n) known.add(`${sec}|${n}`);
    }
  }
  const seen = new Set();
  const missing = [];
  for (const e of entries) {
    const key = `${e.section}|${e.name}`;
    if (known.has(key) || seen.has(key)) continue;
    seen.add(key);
    missing.push({ id: e.name, name: e.name, section: e.section });
  }
  return { missing, registryCount: entries.length, toolCount: list.length };
}

// 统一条目构造：与 data/tools.json 现有 11 字段 + 方案②新增字段完全对齐。
// 诚实性红线：未知字段留空字符串，绝不编造；role 必须与 description 同步
// —— toCandidates 读的是 tool.role，不同步会导致新工具进候选池后描述为空、路由失效。
function makeEntry(entry, { needsEnrichment, source }) {
  const description = String(entry?.description ?? entry?.role ?? '');
  return {
    id: String(entry?.id ?? ''),
    name: String(entry?.name ?? ''),
    section: String(entry?.section ?? ''),
    role: description,
    entry: String(entry?.entry ?? ''),
    config: String(entry?.config ?? ''),
    version: String(entry?.version ?? ''),
    verify: String(entry?.verify ?? ''),
    updateCmd: String(entry?.updateCmd ?? ''),
    patches: String(entry?.patches ?? ''),
    source: String(source ?? entry?.source ?? ''),
    kind: String(entry?.kind ?? 'tool'),
    description,
    needsEnrichment,
  };
}

// 登记一个新工具：必填字段校验 + 按 id 去重。
// 已存在时，只有 needsEnrichment===true 的占位条目允许补全覆盖（保留其
// source 来源标记，说明它源自注册表）；真实条目无条件拒绝覆盖。
export function addTool(tools, entry, filePath = DEFAULT_TOOLS_PATH) {
  const list = Array.isArray(tools) ? tools : [];
  const id = String(entry?.id ?? '').trim();
  const name = String(entry?.name ?? '').trim();
  const kind = String(entry?.kind ?? '').trim();
  const section = String(entry?.section ?? '').trim();
  if (!id || !name) throw new Error('addTool 需要 id 与 name');
  if (kind !== 'skill' && kind !== 'tool') throw new Error(`kind 必须是 skill|tool，收到: ${kind}`);
  if (!VALID_SECTIONS.includes(section)) {
    throw new Error(`section 必须是 ${VALID_SECTIONS.join('|')}，收到: ${section}`);
  }
  const idx = list.findIndex((t) => String(t?.id) === id);
  if (idx >= 0) {
    const existing = list[idx];
    if (existing?.needsEnrichment !== true) {
      throw new Error(`id 已存在且是真实条目，拒绝覆盖: ${id}`);
    }
    // 补全占位：新字段覆盖，needsEnrichment 置 false，保留来源标记。
    const next = list.slice();
    next[idx] = makeEntry({ ...existing, ...entry, id, name, kind, section }, {
      needsEnrichment: false,
      source: existing.source,
    });
    fs.writeFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    return next;
  }
  const description = String(entry?.description ?? entry?.role ?? '');
  const needsEnrichment = !description || !String(entry?.entry ?? '');
  const next = [...list, makeEntry({ ...entry, id, name, kind, section }, {
    needsEnrichment,
    source: 'add',
  })];
  fs.writeFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

// 把 drift.missing 补成占位条目：只写注册表真实给出的名字/分节，其余留空。
export function applyDrift(tools, drift, filePath = DEFAULT_TOOLS_PATH) {
  const list = Array.isArray(tools) ? tools : [];
  const missing = Array.isArray(drift?.missing) ? drift.missing : [];
  const existing = new Set(list.map((t) => String(t?.id)));
  let next = list;
  let added = 0;
  for (const item of missing) {
    const id = String(item?.id ?? '').trim();
    if (!id || existing.has(id)) continue;
    existing.add(id);
    next = [...next, makeEntry({
      id,
      name: String(item?.name ?? id),
      section: String(item?.section ?? ''),
      kind: 'tool',
    }, { needsEnrichment: true, source: 'registry-sync' })];
    added++;
  }
  if (added) fs.writeFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return { tools: next, added };
}

// 升级后回填 version：按 id 精确命中，只改 version 字段。
// 红线：升级后更要重放本地补丁，patches / needsPatch / source 等其余字段一律原样保留。
export function bumpVersion(tools, { id, version } = {}, filePath = DEFAULT_TOOLS_PATH) {
  const list = Array.isArray(tools) ? tools : [];
  const targetId = String(id ?? '').trim();
  const nextVersion = String(version ?? '').trim();
  if (!targetId) throw new Error('bumpVersion 需要 id');
  if (!nextVersion) throw new Error('bumpVersion 需要非空 version');
  const idx = list.findIndex((t) => String(t?.id) === targetId);
  if (idx < 0) throw new Error(`bumpVersion 未找到 id: ${targetId}`);
  const previousVersion = String(list[idx]?.version ?? '');
  // 展开原对象、只覆盖 version：不重建条目，避免丢字段。
  const bumped = { ...list[idx], version: nextVersion };
  const next = list.slice();
  next[idx] = bumped;
  fs.writeFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return { previousVersion, nextVersion, tool: bumped, tools: next };
}
