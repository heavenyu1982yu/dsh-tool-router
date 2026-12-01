// dsh-tool-router/lib/decision.mjs — 单跳 choice 路由判定引擎（纯逻辑 + 可注入依赖）
// 派生自 skill-suggest.mjs（Copyright (c) 2026 DM, MIT）的 buildPrefilterQuestion /
// mergePrefilterChunks / singleHop / resolveDecisionKey / createDecisionPost，按 tool-router 契约改造：
// 候选 = { id, name, description, kind: "skill"|"tool" }；criteria 带 kind 标记 + description（经 normalize 后截断 160 字符）；显式 none；
// 只发 state/model/questions（Decision API 拒绝未知顶层字段）；≤255 options 分片并行；概率门 fail-open。
// 零 DSH 依赖，只用 node 内置能力，node --test 可独立跑。
// MIT License — Copyright (c) 2026 DM

export const DECISION_ENDPOINT = "https://decision.vllm-sr.ai/v1/systemone";
export const DECISION_MODEL = "vllm-sr/d3-turbo";
export const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
export const PREFILTER_CHUNK = 250;
export const MIN_PROBABILITY = 0.5;
const JITTER_MIN_MS = 500;
const JITTER_SPAN_MS = 500;

function normalize(value) {
  return String(value ?? "").replaceAll(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------- 预筛问题（单片）
// opts.chunk = { offset, size }：只取 candidates[offset, offset+size) 做一片（Decision API ≤255 options）。
// criteria 值 = "name [kind]: description"（description 经 normalize 后截断 160 字符；为空则退化为 "name [kind]"），末位显式 "none"（Decision API 无隐式 allow_none）。
export function buildPrefilterQuestion(turnText, candidates, opts = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const chunk = opts.chunk;
  const offset = chunk ? Math.max(0, Math.min(Math.trunc(Number(chunk.offset) || 0), list.length)) : 0;
  const size = chunk
    ? Math.max(1, Math.min(Math.trunc(Number(chunk.size) || PREFILTER_CHUNK), list.length - offset))
    : list.length;
  const slice = list.slice(offset, offset + size);
  const criteria = {};
  slice.forEach((candidate, index) => {
    const name = normalize(candidate?.name);
    const kind = normalize(candidate?.kind);
    const desc = normalize(candidate?.description);
    criteria[String(index + 1)] = desc ? `${name} [${kind}]: ${desc.slice(0, 160)}` : `${name} [${kind}]`;
  });
  const noneKey = String(size + 1);
  criteria[noneKey] = "none";
  return {
    state: normalize(turnText),
    questions: {
      prefilter: {
        type: "choice",
        criteria,
        instructions: `Choose the option number of the single skill or tool that must be loaded for the user's request in state, or option ${noneKey} (none) if nothing fits.`,
      },
    },
  };
}

// ---------------------------------------------------------------- 跨片合并
// responses[i] 对应 offset = i*chunkSize 的片；返回全局概率表 {全局选项号: 概率} 与各片局部胜者 [{globalIndex, p}]。
// none 选项 local = size+1 超出 size 上界 → 自动丢弃，因此 winners 不含 none。
export function mergePrefilterChunks(responses, candidates, chunkSize = PREFILTER_CHUNK) {
  const list = Array.isArray(candidates) ? candidates : [];
  const probabilities = {};
  const winners = [];
  const sizeCap = Math.max(1, Math.trunc(Number(chunkSize) || PREFILTER_CHUNK));
  (Array.isArray(responses) ? responses : []).forEach((res, chunkIndex) => {
    const answer = res?.answers?.prefilter;
    if (!answer) return;
    const offset = chunkIndex * sizeCap;
    const size = Math.min(sizeCap, list.length - offset);
    if (size <= 0) return;
    for (const [key, value] of Object.entries(answer.probabilities ?? {})) {
      const local = Number(key);
      if (Number.isInteger(local) && local >= 1 && local <= size && Number.isFinite(Number(value))) {
        probabilities[String(offset + local)] = Number(value);
      }
    }
    const index = Number(String(answer.choice ?? ""));
    if (Number.isInteger(index) && index >= 1 && index <= size) {
      winners.push({ globalIndex: offset + index, p: Number(answer.probabilities?.[String(index)]) });
    }
  });
  return { probabilities, winners };
}

// ---------------------------------------------------------------- key 链
// env DECISION_API_KEY → ~/.dsh/.credentials.yaml 的 ^\s*DECISION_API_KEY:\s*(.+)$，去成对引号。
export function resolveDecisionKey(readFileText) {
  const fromEnv = process.env.DECISION_API_KEY;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  let text;
  try {
    text = readFileText();
  } catch {
    return null;
  }
  const match = /^\s*DECISION_API_KEY:\s*(.+)$/m.exec(String(text ?? ""));
  if (!match) return null;
  let value = match[1].trim();
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    value = value.slice(1, -1);
  }
  return value || null;
}

// ---------------------------------------------------------------- Decision API POST
// 只发 state/model/questions；显式 Chrome UA；可选 Bearer（无 key 不带头）；
// 请求间 0.5-1s jitter（jitter:false 可关以便测试）；每请求独立 AbortSignal.timeout。
export function createDecisionPost(opts = {}) {
  const {
    fetchImpl = globalThis.fetch,
    apiKey,
    endpoint = DECISION_ENDPOINT,
    model = DECISION_MODEL,
    timeoutMs = 4000,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    random = Math.random,
    userAgent = CHROME_UA,
    jitter = true,
  } = opts;
  let lastAt = null;
  return async (body) => {
    if (jitter && lastAt !== null) await sleep(JITTER_MIN_MS + random() * JITTER_SPAN_MS);
    lastAt = Date.now();
    const headers = { "Content-Type": "application/json", "User-Agent": userAgent };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const payload = {
      state: body?.state,
      model: body?.model ?? model,
      questions: body?.questions ?? {},
    };
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`Decision API HTTP ${response.status}`);
    return await response.json();
  };
}

// ---------------------------------------------------------------- 单跳选择
// 全片并行 choice → 合并全局概率表 → 取各片局部胜者里概率最高者；
// none / 无有效胜者 / 概率 < minProbability / post 异常 → { id: null, reason }（绝不抛错，fail-open）。
export async function selectCandidate({ turnText, candidates, post, opts = {} } = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (list.length === 0) return { id: null, reason: "empty-candidates" };
  if (typeof post !== "function") return { id: null, reason: "no-post" };
  // Decision API 单 choice ≤255 options；每片还要留 1 个显式 none，故有效候选数上限 254。
  const chunkSize = Math.min(254, Math.max(1, Math.trunc(Number(opts.chunkSize) || PREFILTER_CHUNK)));
  const minProbability = Number.isFinite(Number(opts.minProbability)) ? Number(opts.minProbability) : MIN_PROBABILITY;
  try {
    const chunkCount = Math.ceil(list.length / chunkSize);
    let postFailed = false;
    const responses = await Promise.all(
      Array.from({ length: chunkCount }, async (_, chunkIndex) => {
        try {
          const question = buildPrefilterQuestion(turnText, list, {
            chunk: { offset: chunkIndex * chunkSize, size: chunkSize },
          });
          return await post(question);
        } catch {
          postFailed = true;
          return null;
        }
      }),
    );
    const merged = mergePrefilterChunks(responses, list, chunkSize);
    const valid = (merged.winners ?? []).filter(
      (w) => Number.isInteger(w.globalIndex) && w.globalIndex >= 1 && w.globalIndex <= list.length,
    );
    if (valid.length === 0) return { id: null, reason: postFailed ? "post-error" : "no-fit" };
    const best = valid.reduce((a, b) => (Number(b.p) > Number(a.p) ? b : a));
    if (!Number.isFinite(Number(best.p)) || Number(best.p) < minProbability) {
      return { id: null, reason: "low-probability" };
    }
    const winner = list[best.globalIndex - 1];
    return {
      id: winner.id,
      name: winner.name,
      kind: winner.kind,
      probability: Number(best.p),
    };
  } catch {
    return { id: null, reason: "post-error" };
  }
}
