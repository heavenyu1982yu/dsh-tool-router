// decision.test.mjs — dsh-tool-router 单跳 choice 判定引擎单测
// 测试打在公共导出 seam（5 个函数），不碰内部实现；node --test 可独立跑。
// 契约来源：用户下发的 decision.mjs 接口契约 + skill-suggest.mjs（MIT, Copyright (c) 2026 DM）实测判据。
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPrefilterQuestion,
  mergePrefilterChunks,
  resolveDecisionKey,
  createDecisionPost,
  selectCandidate,
} from "./decision.mjs";

const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

const candidates = [
  { id: "s1", name: "skill-alpha", description: "A", kind: "skill" },
  { id: "t1", name: "tool-beta", description: "B", kind: "tool" },
  { id: "s2", name: "skill-gamma", description: "C", kind: "skill" },
];

// ---------------------------------------------------------------- buildPrefilterQuestion
test("buildPrefilterQuestion: criteria maps names+kind and explicit none", () => {
  const q = buildPrefilterQuestion("do X", candidates);
  assert.equal(q.state, "do X");
  assert.equal(q.questions.prefilter.type, "choice");
  const c = q.questions.prefilter.criteria;
  assert.equal(c["1"], "skill-alpha [skill]: A");
  assert.equal(c["2"], "tool-beta [tool]: B");
  assert.equal(c["3"], "skill-gamma [skill]: C");
  assert.equal(c["4"], "none");
  assert.equal(Object.keys(c).length, 4);
});

test("buildPrefilterQuestion: chunk slices with local none numbering", () => {
  const q = buildPrefilterQuestion("q", candidates, { chunk: { offset: 1, size: 2 } });
  const c = q.questions.prefilter.criteria;
  assert.deepEqual(c, { "1": "tool-beta [tool]: B", "2": "skill-gamma [skill]: C", "3": "none" });
});

test("buildPrefilterQuestion: empty candidates still has explicit none", () => {
  const q = buildPrefilterQuestion("q", []);
  assert.deepEqual(q.questions.prefilter.criteria, { "1": "none" });
});

test("buildPrefilterQuestion: long description truncated to exactly 160 chars", () => {
  const long = "x".repeat(200);
  const q = buildPrefilterQuestion("q", [{ id: "t", name: "long-tool", description: long, kind: "tool" }]);
  const value = q.questions.prefilter.criteria["1"];
  const prefix = "long-tool [tool]: ";
  assert.ok(value.startsWith(prefix));
  const descPart = value.slice(prefix.length);
  assert.equal(descPart.length, 160);
  assert.equal(descPart, long.slice(0, 160));
  assert.equal(value, `${prefix}${long.slice(0, 160)}`);
});

test("buildPrefilterQuestion: empty/missing/blank description falls back to name [kind] without trailing colon", () => {
  const q = buildPrefilterQuestion("q", [
    { id: "a", name: "empty-desc", description: "", kind: "tool" },
    { id: "b", name: "no-desc", kind: "tool" },
    { id: "c", name: "blank-desc", description: "   \t ", kind: "skill" },
  ]);
  const c = q.questions.prefilter.criteria;
  assert.equal(c["1"], "empty-desc [tool]");
  assert.equal(c["2"], "no-desc [tool]");
  assert.equal(c["3"], "blank-desc [skill]");
  assert.ok(!Object.values(c).some((v) => v.includes(": ")));
});

// ---------------------------------------------------------------- mergePrefilterChunks
test("mergePrefilterChunks: cross-chunk global renumbering, none option dropped", () => {
  const four = [...candidates, { id: "t2", name: "tool-delta", description: "D", kind: "tool" }];
  const responses = [
    { answers: { prefilter: { choice: "1", probabilities: { "1": 0.8, "2": 0.1, "3": 0.1 } } } },
    { answers: { prefilter: { choice: "2", probabilities: { "1": 0.3, "2": 0.9, "3": 0.01 } } } },
  ];
  const m = mergePrefilterChunks(responses, four, 2);
  assert.deepEqual(m.probabilities, { "1": 0.8, "2": 0.1, "3": 0.3, "4": 0.9 });
  assert.deepEqual(m.winners, [
    { globalIndex: 1, p: 0.8 },
    { globalIndex: 4, p: 0.9 },
  ]);
});

test("mergePrefilterChunks: malformed responses are tolerated", () => {
  const m = mergePrefilterChunks([null, {}, { answers: {} }, { answers: { prefilter: { choice: "99", probabilities: { x: "y" } } } }], candidates, 3);
  assert.deepEqual(m, { probabilities: {}, winners: [] });
});

// ---------------------------------------------------------------- resolveDecisionKey
test("resolveDecisionKey: env wins over file and file is not read", () => {
  const prev = process.env.DECISION_API_KEY;
  process.env.DECISION_API_KEY = "  env-key  ";
  let called = false;
  try {
    assert.equal(
      resolveDecisionKey(() => {
        called = true;
        return "DECISION_API_KEY: file-key";
      }),
      "env-key",
    );
    assert.equal(called, false);
  } finally {
    if (prev === undefined) delete process.env.DECISION_API_KEY;
    else process.env.DECISION_API_KEY = prev;
  }
});

test("resolveDecisionKey: file regex + quote stripping", () => {
  const prev = process.env.DECISION_API_KEY;
  delete process.env.DECISION_API_KEY;
  try {
    assert.equal(resolveDecisionKey(() => 'refs:\n  DECISION_API_KEY: "file-key"\n'), "file-key");
    assert.equal(resolveDecisionKey(() => "DECISION_API_KEY: 'single'\n"), "single");
    assert.equal(resolveDecisionKey(() => "DECISION_API_KEY: bare\n"), "bare");
  } finally {
    if (prev !== undefined) process.env.DECISION_API_KEY = prev;
  }
});

test("resolveDecisionKey: read error and missing key -> null", () => {
  const prev = process.env.DECISION_API_KEY;
  delete process.env.DECISION_API_KEY;
  try {
    assert.equal(
      resolveDecisionKey(() => {
        throw new Error("boom");
      }),
      null,
    );
    assert.equal(resolveDecisionKey(() => "OTHER: x"), null);
    assert.equal(resolveDecisionKey(() => null), null);
  } finally {
    if (prev !== undefined) process.env.DECISION_API_KEY = prev;
  }
});

// ---------------------------------------------------------------- createDecisionPost
test("createDecisionPost: UA/signal/Bearer/payload only state-model-questions", async () => {
  let captured;
  const fetchImpl = async (url, init) => {
    captured = { url, init };
    return { ok: true, json: async () => ({ answers: {} }) };
  };
  const post = createDecisionPost({ fetchImpl, apiKey: "k1", jitter: false });
  await post({
    state: "s",
    questions: { prefilter: { type: "choice", criteria: { "1": "x" } } },
    model: "custom-model",
    controls: { think_mode: "never" },
  });
  assert.equal(captured.url, "https://decision.vllm-sr.ai/v1/systemone");
  assert.equal(captured.init.method, "POST");
  assert.equal(captured.init.headers["User-Agent"], CHROME_UA);
  assert.equal(captured.init.headers.Authorization, "Bearer k1");
  assert.ok(captured.init.signal instanceof AbortSignal);
  const body = JSON.parse(captured.init.body);
  assert.deepEqual(Object.keys(body).sort(), ["model", "questions", "state"]);
  assert.equal(body.model, "custom-model");
});

test("createDecisionPost: no key -> no Authorization header", async () => {
  let captured;
  const post = createDecisionPost({
    fetchImpl: async (_url, init) => {
      captured = init;
      return { ok: true, json: async () => ({}) };
    },
    jitter: false,
  });
  await post({ state: "s", questions: {} });
  assert.equal(captured.headers.Authorization, undefined);
  assert.equal(captured.headers["Content-Type"], "application/json");
});

test("createDecisionPost: jitter default 0.5-1s, can be disabled", async () => {
  const sleepCalls = [];
  const fetchImpl = async () => ({ ok: true, json: async () => ({}) });
  const noJitter = createDecisionPost({ fetchImpl, jitter: false, sleep: async (ms) => sleepCalls.push(ms) });
  await noJitter({ state: "a", questions: {} });
  await noJitter({ state: "b", questions: {} });
  assert.equal(sleepCalls.length, 0);

  const withJitter = createDecisionPost({
    fetchImpl,
    random: () => 0.5,
    sleep: async (ms) => sleepCalls.push(ms),
  });
  await withJitter({ state: "a", questions: {} });
  await withJitter({ state: "b", questions: {} });
  assert.equal(sleepCalls.length, 1);
  assert.ok(sleepCalls[0] >= 500 && sleepCalls[0] <= 1000);
});

test("createDecisionPost: non-ok HTTP throws", async () => {
  const post = createDecisionPost({
    fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({}) }),
    jitter: false,
  });
  await assert.rejects(() => post({ state: "s", questions: {} }), /HTTP 400/);
});

// ---------------------------------------------------------------- selectCandidate
test("selectCandidate: single chunk success returns winner id/name/kind/probability", async () => {
  const calls = [];
  const post = async (body) => {
    calls.push(body);
    return {
      answers: { prefilter: { choice: "2", probabilities: { "1": 0.1, "2": 0.92, "3": 0.03, "4": 0.01 } } },
    };
  };
  const r = await selectCandidate({ turnText: "q", candidates, post, opts: { minProbability: 0.5 } });
  assert.deepEqual(r, { id: "t1", name: "tool-beta", kind: "tool", probability: 0.92 });
  assert.equal(calls.length, 1);
});

test("selectCandidate: none winner -> {id:null, reason} (fail-open)", async () => {
  const post = async () => ({
    answers: { prefilter: { choice: "4", probabilities: { "1": 0.1, "2": 0.1, "3": 0.1, "4": 0.7 } } },
  });
  const r = await selectCandidate({ turnText: "q", candidates, post });
  assert.equal(r.id, null);
  assert.equal(typeof r.reason, "string");
  assert.ok(r.reason.length > 0);
});

test("selectCandidate: probability below threshold -> low-probability fail-open", async () => {
  const post = async () => ({
    answers: { prefilter: { choice: "2", probabilities: { "1": 0.2, "2": 0.3, "3": 0.1, "4": 0.4 } } },
  });
  const r = await selectCandidate({ turnText: "q", candidates, post, opts: { minProbability: 0.5 } });
  assert.equal(r.id, null);
  assert.equal(r.reason, "low-probability");
});

test("selectCandidate: empty candidates -> fail-open without calling post", async () => {
  let called = false;
  const r = await selectCandidate({
    turnText: "q",
    candidates: [],
    post: async () => {
      called = true;
      return {};
    },
  });
  assert.equal(r.id, null);
  assert.equal(typeof r.reason, "string");
  assert.equal(called, false);
});

test("selectCandidate: post throws -> fail-open without throwing", async () => {
  const r = await selectCandidate({
    turnText: "q",
    candidates,
    post: async () => {
      throw new Error("network down");
    },
  });
  assert.equal(r.id, null);
  assert.equal(r.reason, "post-error");
});

test("selectCandidate: >255 options chunked into parallel posts then global winner", async () => {
  const many = Array.from({ length: 300 }, (_, i) => ({
    id: `t${i}`,
    name: `tool-${i}`,
    description: "d",
    kind: "tool",
  }));
  const calls = [];
  const post = async (body) => {
    calls.push(body);
    return { answers: { prefilter: { choice: "1", probabilities: { "1": 0.6, "2": 0.2, "3": 0.1 } } } };
  };
  const r = await selectCandidate({ turnText: "q", candidates: many, post, opts: { chunkSize: 250, minProbability: 0.5 } });
  assert.equal(calls.length, 2);
  const sizes = calls.map((c) => Object.keys(c.questions.prefilter.criteria).length);
  assert.deepEqual(sizes, [251, 51]);
  assert.equal(r.id, "t0");
  assert.equal(r.probability, 0.6);
});

test("selectCandidate: chunkSize clamped to respect 255-option ceiling", async () => {
  const many = Array.from({ length: 600 }, (_, i) => ({
    id: `t${i}`,
    name: `tool-${i}`,
    description: "d",
    kind: "tool",
  }));
  const optionCounts = [];
  const post = async (body) => {
    optionCounts.push(Object.keys(body.questions.prefilter.criteria).length);
    return { answers: { prefilter: { choice: "1", probabilities: { "1": 0.7 } } } };
  };
  await selectCandidate({ turnText: "q", candidates: many, post, opts: { chunkSize: 500 } });
  assert.equal(optionCounts.length, 3);
  assert.ok(optionCounts.every((n) => n <= 255));
});
