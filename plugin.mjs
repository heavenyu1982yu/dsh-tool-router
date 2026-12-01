// dsh-tool-router — cordis 插件：统一「技能 + 工具」候选池，按当前用户请求注入一条
// advisory <tool_relevance> 提示（agent/pre-step）。判定后端 = Decision API d3-turbo，
// 由兄弟模块 ./lib/decision.mjs（selectCandidate / resolveDecisionKey / createDecisionPost）
// 与 ./lib/registry.mjs（loadTools / toCandidates）提供；两者用惰性动态 import 解耦，
// 保证 node --check 只验语法、node --test 用注入桩即可独立跑，不依赖 lib/ 是否已落盘。
//
// 形状沿用上游 dsh-skill-suggest（MIT, Copyright (c) 2026 DM）的 cordis 三导出：
// named exports name / inject / apply；绝不加 export default apply —— loader 解析为
// exports.default ?? exports，default 会把插件解包成裸函数丢掉 inject → ctx.skills 报错。
//
// fail-open：任何异常只写 JSONL trace（~/.dsh/tool-router.trace.jsonl，env 可覆盖），
// 绝不阻塞步骤；snapshot 不完整时不动作（last-good 原则）。
import { appendFileSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

export const name = "tool-router";
// 与 tool-skill 完全同款三键（agents 一并对齐：事件 scope 解析的先例全集）。
export const inject = ["agents", "tools", "skills"];

const CREDENTIALS_PATH = join(homedir(), ".dsh", ".credentials.yaml");

export function defaultTracePath() {
  return process.env.DSH_TOOL_ROUTER_TRACE || join(homedir(), ".dsh", "tool-router.trace.jsonl");
}

// report 组装：deps.report（测试桩）→ 默认 JSONL 追加；trace 写失败绝不干扰主流程。
export function makeReport(deps = {}) {
  if (typeof deps.report === "function") return deps.report;
  const path = deps.tracePath || defaultTracePath();
  return (event) => {
    try {
      appendFileSync(path, JSON.stringify({ t: new Date().toISOString(), ...event }) + "\n");
    } catch {
      /* 观测面自身永不抛错 */
    }
  };
}

// 惰性、可复用地加载兄弟模块；失败时清缓存允许下次重试（fail-open 的上层仍吞异常）。
let libPromise = null;
export function loadLib() {
  if (!libPromise) {
    libPromise = Promise.all([
      import("./lib/decision.mjs"),
      import("./lib/registry.mjs"),
    ])
      .then(([decision, registry]) => ({ ...decision, ...registry }))
      .catch((error) => {
        libPromise = null;
        throw error;
      });
  }
  return libPromise;
}

// 只认 source.kind === "user" 的直接用户输入；tool-result（kind="tool"）与 assistant
// 消息不是「新回合」。pre-step 的 claimed = 本步 inbox 新批次，纯 tool 步返回 ""。
export function extractTurnText(messages) {
  if (!Array.isArray(messages)) return "";
  const parts = [];
  for (const message of messages) {
    if (message?.source?.kind !== "user") continue;
    for (const block of message.content ?? []) {
      if (block?.type !== "text") continue;
      const text = String(block.text ?? "").trim();
      if (text) parts.push(text);
    }
  }
  return parts.join("\n");
}

// 注入消息：role=user 的文本块 + source.kind="tool-router"（供去重与本步溯源）。
// advisory 语义写死在文案里（Ignore this if it does not fit），不改 roster / tool 定义。
export function makeInjectionMessage(winner) {
  const label = `${winner.name} (${winner.kind ?? "tool"})`;
  return {
    id: randomUUID(),
    role: "user",
    content: [
      {
        type: "text",
        text: `<tool_relevance>\nRelevant to the current request: ${label}. Ignore this if it does not fit.\n</tool_relevance>`,
      },
    ],
    source: { kind: "tool-router", name: winner.name },
  };
}

async function defaultCandidates(invocable, config, deps) {
  const lib = await (deps.loadLib ?? loadLib)();
  const skillCandidates = invocable.map((s) => ({
    id: s.name,
    name: s.name,
    description: String(s?.description ?? ""),
    kind: "skill",
  }));
  let toolCandidates = [];
  if (typeof lib.loadTools === "function") {
    const tools = lib.loadTools(config.toolsPath);
    toolCandidates =
      typeof lib.toCandidates === "function" ? lib.toCandidates(tools) : tools;
  }
  return [...skillCandidates, ...toolCandidates];
}

async function defaultSuggest({ turnText, candidates, signal, config, deps }) {
  const lib = await (deps.loadLib ?? loadLib)();
  let apiKey = null;
  if (typeof deps.resolveKey === "function") {
    apiKey = deps.resolveKey();
  } else if (typeof lib.resolveDecisionKey === "function") {
    try {
      apiKey = lib.resolveDecisionKey(() => readFileSync(CREDENTIALS_PATH, "utf8"));
    } catch {
      apiKey = null;
    }
  }
  const postOpts = {
    apiKey,
    endpoint: config.endpoint,
    model: config.model,
    timeoutMs: config.timeoutMs,
  };
  const post =
    typeof deps.createPost === "function"
      ? deps.createPost(postOpts)
      : typeof lib.createDecisionPost === "function"
        ? lib.createDecisionPost(postOpts)
        : null;
  return lib.selectCandidate({
    turnText,
    candidates,
    post,
    opts: {
      minProbability: config.minProbability ?? 0.5,
      chunkSize: config.chunk ?? 250,
      signal,
    },
  });
}

// 门序：reject → enabled → dup → 新用户输入 → 快照完整 → 有候选 →
// selectCandidate → 概率门 → 注入（异常一律 fail-open 吞掉，但每道门 report 留痕）。
export function makeHandler(ctx, config = {}, deps = {}) {
  const enabled = config.enabled !== false;
  const report = makeReport({ ...deps, tracePath: deps.tracePath ?? config.tracePath });
  return async (args, next) => {
    const decision = await next();
    const stop = (reason, extra) => {
      report({ reason, ...(extra ?? {}) });
      return decision;
    };
    if (!decision || decision.kind === "reject") return stop("reject");
    if (!enabled) return stop("disabled");
    // 本步已建议过（重放/竞争防护）——与 skill-suggest 的 source.kind 互斥。
    if (
      Array.isArray(decision.messages) &&
      decision.messages.some((m) => m?.source?.kind === "tool-router")
    ) {
      return stop("dup");
    }
    const turnText = extractTurnText(args.messages);
    if (!turnText) return stop("no-turn");
    try {
      const snapshot = await ctx.skills.snapshot({
        cwd: args.agent?.session?.header?.cwd,
        signal: args.signal,
        scope: args.agent,
      });
      if (!snapshot?.complete) {
        return stop("snapshot-incomplete", { total: snapshot?.skills?.length ?? 0 });
      }
      const invocable = (snapshot.skills ?? []).filter((s) =>
        Boolean(s?.invocation?.modelInvocable),
      );
      const candidates = deps.candidates
        ? await deps.candidates({ invocable, config })
        : await defaultCandidates(invocable, config, deps);
      // 观测入池实数：过闸技能数 / 工具数 / 候选总数，不参与判定，仅写 JSONL trace。
      report({
        stage: "candidates",
        skillCount: invocable.length,
        toolCount: Math.max(0, candidates.length - invocable.length),
        total: candidates.length,
      });
      if (!candidates.length) return stop("no-candidates");
      const winner = deps.suggest
        ? await deps.suggest({ turnText, candidates, signal: args.signal })
        : await defaultSuggest({ turnText, candidates, signal: args.signal, config, deps });
      if (!winner?.name) return stop(winner?.reason ?? "no-result");
      const probability = winner.probability;
      if (typeof probability === "number" && probability < (config.minProbability ?? 0.5)) {
        return stop("low-probability", { name: winner.name, probability });
      }
      report({ reason: "suggested", name: winner.name, kind: winner.kind, probability });
      return {
        ...decision,
        messages: [...decision.messages, makeInjectionMessage(winner)],
      };
    } catch (error) {
      report({ reason: "error", error: String(error?.stack ?? error) });
      return decision; // fail-open：任何异常只不建议，绝不阻塞步骤
    }
  };
}

export function apply(ctx, config = {}) {
  // boot 注册标记：区分「插件没挂上」（无此行）vs「挂上但早退」（有 boot + 门 reason）。
  makeReport({ tracePath: config?.tracePath })({
    stage: "boot",
    event: "apply",
    config: { enabled: config?.enabled ?? null, keys: Object.keys(config ?? {}) },
  });
  ctx.on("agent/pre-step", makeHandler(ctx, config));
}

// 绝不加 `export default apply`：cordis-plugin-loader 解析是 exports.default ?? exports，
// default 导出会把插件解包成裸函数 → Inject.resolve(fn.inject=∅) → fiber 无 inject →
// 运行期 ctx.skills 报 "cannot get property without inject"（上游 2026-09-24 实锤）。
