// dsh-tool-router 门序测试：依赖全部用桩注入，不发网络请求、不依赖 lib/ 落盘。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractTurnText,
  makeInjectionMessage,
  makeReport,
  makeHandler,
  apply,
  loadLib,
} from "./plugin.mjs";

// ------------------------------------------------------------------ 测试桩
const userDecision = (extra = {}) => ({ kind: "proceed", messages: [], ...extra });

const userArgs = (text = "帮我做个PPT") => ({
  messages: [
    {
      role: "user",
      source: { kind: "user" },
      content: [{ type: "text", text }],
    },
  ],
  agent: { session: { header: { cwd: "/work" } } },
  signal: undefined,
});

const completeSkillsCtx = () => ({
  skills: {
    snapshot: async () => ({
      complete: true,
      skills: [
        { name: "pptx-generator", invocation: { modelInvocable: true } },
        { name: "csv-data-summarizer", invocation: { modelInvocable: true } },
        { name: "not-invocable", invocation: { modelInvocable: false } },
      ],
    }),
  },
});

const winner = { id: "pptx-generator", name: "pptx-generator", kind: "skill", probability: 0.9 };

function stubDeps(events, over = {}) {
  return {
    report: (e) => events.push(e),
    candidates: async ({ invocable }) => [
      ...invocable.map((s) => ({ id: s.name, name: s.name, description: "d", kind: "skill" })),
      { id: "t1", name: "shell", description: "run cmd", kind: "tool" },
    ],
    suggest: async () => winner,
    ...over,
  };
}

// ------------------------------------------------------------------ extractTurnText

test("extractTurnText: 只拼 direct-user 的 text block，按序 trim", () => {
  const messages = [
    { source: { kind: "user" }, content: [{ type: "text", text: "  第一句  " }] },
    { source: { kind: "user" }, content: [{ type: "text", text: "第二句" }, { type: "text", text: "第三句" }] },
    { source: { kind: "tool" }, content: [{ type: "tool-result", text: "噪音" }] },
    { source: { kind: "model" }, content: [{ type: "text", text: "assistant" }] },
  ];
  assert.equal(extractTurnText(messages), "第一句\n第二句\n第三句");
});

test("extractTurnText: 非数组/纯 tool 步/空白 → 空串", () => {
  assert.equal(extractTurnText(undefined), "");
  assert.equal(extractTurnText(null), "");
  assert.equal(extractTurnText([{ source: { kind: "tool" }, content: [{ type: "text", text: "x" }] }]), "");
  assert.equal(extractTurnText([{ source: { kind: "user" }, content: [{ type: "text", text: "  \n " }] }]), "");
});

// ------------------------------------------------------------------ makeInjectionMessage

test("makeInjectionMessage: role/source/advisory 文案与 kind 标注齐全", () => {
  const msg = makeInjectionMessage(winner);
  assert.match(msg.id, /^[0-9a-f-]{36}$/);
  assert.equal(msg.role, "user");
  assert.equal(msg.content[0].type, "text");
  assert.match(msg.content[0].text, /<tool_relevance>/);
  assert.match(msg.content[0].text, /pptx-generator \(skill\)/);
  assert.match(msg.content[0].text, /Ignore this if it does not fit/);
  assert.deepEqual(msg.source, { kind: "tool-router", name: "pptx-generator" });
});

test("makeInjectionMessage: 缺 kind 时默认 tool", () => {
  const msg = makeInjectionMessage({ name: "shell" });
  assert.match(msg.content[0].text, /shell \(tool\)/);
});

// ------------------------------------------------------------------ 门序

test("gate: reject 决策短路，不触碰 snapshot", async () => {
  const events = [];
  let snapshotCalled = false;
  const ctx = { skills: { snapshot: async () => { snapshotCalled = true; return { complete: true, skills: [] }; } } };
  const handler = makeHandler(ctx, {}, stubDeps(events));
  const decision = { kind: "reject", messages: [] };
  const out = await handler(userArgs(), async () => decision);
  assert.equal(out, decision);
  assert.equal(snapshotCalled, false);
  assert.equal(events.at(-1).reason, "reject");
});

test("gate: enabled=false 短路", async () => {
  const events = [];
  const handler = makeHandler(completeSkillsCtx(), { enabled: false }, stubDeps(events));
  const decision = userDecision();
  assert.equal(await handler(userArgs(), async () => decision), decision);
  assert.equal(events.at(-1).reason, "disabled");
});

test("gate: 本步已注入过（source.kind=tool-router）去重", async () => {
  const events = [];
  const handler = makeHandler(completeSkillsCtx(), {}, stubDeps(events));
  const decision = userDecision({ messages: [{ source: { kind: "tool-router" }, content: [] }] });
  assert.equal(await handler(userArgs(), async () => decision), decision);
  assert.equal(events.at(-1).reason, "dup");
});

test("gate: 无直接用户输入（纯 tool 步）短路", async () => {
  const events = [];
  const handler = makeHandler(completeSkillsCtx(), {}, stubDeps(events));
  const args = { messages: [{ source: { kind: "tool" }, content: [{ type: "tool-result", text: "x" }] }], agent: {} };
  const decision = userDecision();
  assert.equal(await handler(args, async () => decision), decision);
  assert.equal(events.at(-1).reason, "no-turn");
});

test("gate: snapshot 不完整不动作（last-good）", async () => {
  const events = [];
  const ctx = { skills: { snapshot: async () => ({ complete: false, skills: [] }) } };
  const handler = makeHandler(ctx, {}, stubDeps(events));
  const decision = userDecision();
  assert.equal(await handler(userArgs(), async () => decision), decision);
  assert.equal(events.at(-1).reason, "snapshot-incomplete");
});

test("gate: 有 invocable 候选但 suggest 无结果 → 不注入", async () => {
  const events = [];
  const handler = makeHandler(completeSkillsCtx(), {}, stubDeps(events, { suggest: async () => ({ reason: "no-key" }) }));
  const decision = userDecision();
  assert.equal(await handler(userArgs(), async () => decision), decision);
  assert.equal(events.at(-1).reason, "no-key");
});

test("gate: 概率低于 minProbability → 不注入", async () => {
  const events = [];
  const low = { ...winner, probability: 0.2 };
  const handler = makeHandler(completeSkillsCtx(), { minProbability: 0.5 }, stubDeps(events, { suggest: async () => low }));
  const decision = userDecision();
  assert.equal(await handler(userArgs(), async () => decision), decision);
  assert.equal(events.at(-1).reason, "low-probability");
  assert.equal(events.at(-1).probability, 0.2);
});

test("gate: 成功注入一条消息，原 messages 保留，source.kind 正确", async () => {
  const events = [];
  const original = { source: { kind: "user" }, content: [{ type: "text", text: "hi" }] };
  const decision = userDecision({ messages: [original] });
  const handler = makeHandler(completeSkillsCtx(), {}, stubDeps(events));
  const out = await handler(userArgs(), async () => decision);
  assert.notEqual(out, decision);
  assert.equal(out.messages.length, 2);
  assert.equal(out.messages[0], original);
  assert.equal(out.messages[1].source.kind, "tool-router");
  assert.equal(events.at(-1).reason, "suggested");
  assert.equal(events.at(-1).name, "pptx-generator");
});

test("fail-open: suggest 抛异常 → 吞掉并返回原 decision，error 留痕", async () => {
  const events = [];
  const handler = makeHandler(completeSkillsCtx(), {}, stubDeps(events, {
    suggest: async () => { throw new Error("boom"); },
  }));
  const decision = userDecision();
  assert.equal(await handler(userArgs(), async () => decision), decision);
  const last = events.at(-1);
  assert.equal(last.reason, "error");
  assert.match(last.error, /boom/);
});

test("fail-open: snapshot 抛异常 → 返回原 decision", async () => {
  const events = [];
  const ctx = { skills: { snapshot: async () => { throw new Error("snap-fail"); } } };
  const handler = makeHandler(ctx, {}, stubDeps(events));
  const decision = userDecision();
  assert.equal(await handler(userArgs(), async () => decision), decision);
  assert.equal(events.at(-1).reason, "error");
});

// ------------------------------------------------------------------ boot trace / 契约

test("boot: apply 注册 agent/pre-step 且写一条 boot trace", () => {
  const tracePath = join(tmpdir(), `tool-router.test.trace.${process.pid}.jsonl`);
  process.env.DSH_TOOL_ROUTER_TRACE = tracePath;
  let registered = null;
  apply({ on: (evt, fn) => { registered = { evt, fn }; } }, { enabled: true });
  assert.equal(registered.evt, "agent/pre-step");
  assert.equal(typeof registered.fn, "function");
  assert.ok(existsSync(tracePath), "boot trace 文件应被创建");
  const lines = readFileSync(tracePath, "utf8").trim().split("\n").filter(Boolean);
  const boot = lines.map((l) => JSON.parse(l)).find((e) => e.stage === "boot");
  assert.ok(boot, "应有 stage=boot 记录");
  assert.equal(boot.event, "apply");
  delete process.env.DSH_TOOL_ROUTER_TRACE;
});

test("contract: name/inject 三键与上游 tool-skill 对齐", async () => {
  const mod = await import("./plugin.mjs");
  assert.equal(mod.name, "tool-router");
  assert.deepEqual(mod.inject, ["agents", "tools", "skills"]);
  assert.equal(Object.prototype.hasOwnProperty.call(mod, "default"), false, "绝不能有 default 导出");
  assert.equal(typeof loadLib, "function");
});

test("makeReport: 注入 report 优先；默认写 JSONL 失败静默", () => {
  const seen = [];
  const fn = makeReport({ report: (e) => seen.push(e) });
  fn({ reason: "x" });
  assert.deepEqual(seen, [{ reason: "x" }]);
  const silent = makeReport({ tracePath: "/nonexistent-dir-xyz/t.trace" });
  assert.doesNotThrow(() => silent({ reason: "y" }));
});

// ------------------------------------------------------------------ config.chunk 传导

test("config.chunk 经 chunkSize 传导，真实改变 selectCandidate 分片数", async () => {
  const { selectCandidate } = await import("./lib/decision.mjs");
  const many = Array.from({ length: 51 }, (_, i) => ({
    id: `t${i}`, name: `tool-${i}`, description: "d", kind: "tool",
  }));
  const run = async (config) => {
    const events = [];
    const calls = [];
    const deps = {
      ...stubDeps(events),
      suggest: undefined, // 走 defaultSuggest，才能验证 opts 传导
      resolveKey: () => "key",
      candidates: async () => many,
      loadLib: async () => ({
        resolveDecisionKey: () => "key",
        createDecisionPost: () => async (body) => {
          calls.push(body);
          return { answers: { prefilter: { choice: "1", probabilities: { "1": 0.9 } } } };
        },
        selectCandidate, // 真实分片逻辑
      }),
    };
    await makeHandler(completeSkillsCtx(), config, deps)(userArgs(), async () => userDecision());
    return calls;
  };
  const small = await run({ chunk: 25 });
  assert.equal(small.length, 3, `51 候选 / chunk=25 应分 3 片，实际 ${small.length}`);
  const large = await run({}); // 默认 250
  assert.equal(large.length, 1, `51 候选 / 默认 chunk=250 应分 1 片，实际 ${large.length}`);
});

// ------------------------------------------------------------------ candidates trace 观测

test("candidates trace: 正常路径记 skillCount/toolCount/total 实数", async () => {
  const events = [];
  // completeSkillsCtx 的 snapshot 有 2 个 modelInvocable=true；stubDeps 默认 candidates 再补 1 个 tool。
  const handler = makeHandler(completeSkillsCtx(), {}, stubDeps(events));
  await handler(userArgs(), async () => userDecision());
  const row = events.find((e) => e.stage === "candidates");
  assert.ok(row, "应有 stage=candidates 记录");
  assert.equal(row.skillCount, 2);
  assert.equal(row.toolCount, 1);
  assert.equal(row.total, 3);
  assert.ok(events.some((e) => e.reason === "suggested"));
});

test("candidates trace: no-candidates 早退也留痕（三数以 total 为准）", async () => {
  const events = [];
  const deps = stubDeps(events, { candidates: async () => [] });
  const handler = makeHandler(completeSkillsCtx(), {}, deps);
  const out = await handler(userArgs(), async () => userDecision());
  assert.equal(out.messages.length, 0);
  const row = events.find((e) => e.stage === "candidates");
  assert.ok(row, "no-candidates 早退前仍应写一条 candidates 记录");
  assert.equal(row.skillCount, 2);
  assert.equal(row.toolCount, 0);
  assert.equal(row.total, 0);
  assert.equal(events.at(-1).reason, "no-candidates");
});
