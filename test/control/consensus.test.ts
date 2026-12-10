/**
 * Free-model quality guards: replies from tiny models don't count for judgement
 * calls, and a change needs two independent approvals from different models.
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setupEnv, FakeGateway, type FakeReply } from "./helpers.ts";

const served = (content: string, model: string): FakeReply => ({ status: 200, body: { model, choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } } });

setupEnv({ EVOLVE_MAX_REQUESTS_PER_CYCLE: "20" });
const gw = new FakeGateway();

let Budget: typeof import("../../src/llm/budget.ts");
let Critic: typeof import("../../src/agents/critic.ts");
let Router: typeof import("../../src/llm/router.ts");
let sqlite: typeof import("../../src/db/index.ts").sqlite;

before(async () => {
  await gw.start();
  ({ sqlite } = await import("../../src/db/index.ts"));
  Budget = await import("../../src/llm/budget.ts");
  Critic = await import("../../src/agents/critic.ts");
  Router = await import("../../src/llm/router.ts");
});
after(() => gw.stop());
beforeEach(() => { gw.reset(); Budget.closeBreaker("test"); sqlite.exec("DELETE FROM llm_calls;"); });

test("model size is read off the model id (active MoE params ignored)", () => {
  assert.equal(Budget.modelParamsB("liquid/lfm-3-1.7b:free"), 1.7);
  assert.equal(Budget.modelParamsB("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning"), 30);
  assert.equal(Budget.modelParamsB("openai/gpt-oss-120b"), 120);
  assert.equal(Budget.modelParamsB("nvidia/nemotron-3-ultra-550b-a55b:free"), 550);
  assert.equal(Budget.modelParamsB("gemini-3.8-flash"), null, "no size in the name: not judged");
  assert.equal(Budget.tooSmall("liquid/lfm-3-1.7b:free", 20), true);
  assert.equal(Budget.tooSmall("gemini-3.8-flash", 20), false);
  assert.equal(Budget.tooSmall("liquid/lfm-3-1.7b:free", undefined), false);
});

test("a judgement call answered by a tiny model is discarded and retried", async () => {
  gw.reply(served(JSON.stringify({ approved: true, criteria: [] }), "liquid/lfm-3-1.7b:free"), served(JSON.stringify({ approved: false, criteria: [], feedback: "real review" }), "openai/gpt-oss-120b"));
  const r = await Router.chatForTask("review", [{ role: "user", content: "review this" }], { jsonMode: true });
  assert.equal(r.meta.model, "openai/gpt-oss-120b");
  assert.equal((r.data as { feedback: string }).feedback, "real review");
  const rows = sqlite.prepare("SELECT error FROM llm_calls ORDER BY created_at").all() as Array<{ error: string | null }>;
  assert.match(rows[0].error ?? "", /model too small/);
});

const input = { feature: { title: "Habits", description: "d" }, milestone: { title: "m", description: "d" }, acceptance: ["A", "B"], patch: "+x", gates: [] };
const verdict = (model: string, approved: boolean, passB = true) => ({
  approved, superficial: false, feedback: `${model} says ${approved}`, model,
  criteria: [{ criterion: "A", passed: true, evidence: "e" }, { criterion: "B", passed: passB, evidence: "e" }],
});
function scripted(list: ReturnType<typeof verdict>[]) {
  let i = 0;
  const calls: string[] = [];
  const fn = async () => { const v = list[i++]; calls.push(v.model); return v; };
  return { fn, calls };
}

test("consensus: two different models must both approve", async () => {
  const s = scripted([verdict("gpt-oss-120b", true), verdict("gemini-3.8-flash", true)]);
  const v = await Critic.reviewDeliveryConsensus(input, s.fn as never);
  assert.equal(v.approved, true);
  assert.deepEqual(v.reviewers, ["gpt-oss-120b", "gemini-3.8-flash"]);
});

test("consensus: a rejection decides it in one call; a second-reviewer rejection is explained", async () => {
  const first = scripted([verdict("gpt-oss-120b", false)]);
  const v1 = await Critic.reviewDeliveryConsensus(input, first.fn as never);
  assert.equal(v1.approved, false);
  assert.equal(first.calls.length, 1);
  const second = scripted([verdict("gpt-oss-120b", true), verdict("gemini-3.8-flash", false)]);
  const v2 = await Critic.reviewDeliveryConsensus(input, second.fn as never);
  assert.equal(v2.approved, false);
  assert.match(v2.feedback, /second reviewer \(gemini-3.8-flash\) rejected/);
});

test("consensus: same model twice or a tiny model doesn't count as a second opinion", async () => {
  const s = scripted([verdict("gpt-oss-120b", true), verdict("gpt-oss-120b", true), verdict("liquid/lfm-3-1.7b:free", true)]);
  const v = await Critic.reviewDeliveryConsensus(input, s.fn as never);
  assert.equal(s.calls.length, 3, "kept asking for an independent reviewer, up to 3 calls");
  assert.equal(v.approved, true, "one independent approval is accepted rather than stalling the run");
  assert.deepEqual(v.reviewers, ["gpt-oss-120b"]);
  const tinyReject = scripted([verdict("liquid/lfm-3-1.7b:free", false), verdict("gpt-oss-120b", true), verdict("gemini-3.8-flash", true)]);
  assert.equal((await Critic.reviewDeliveryConsensus(input, tinyReject.fn as never)).approved, true, "a tiny model's rejection doesn't block");
});

test("consensus: a criterion passes only if every reviewer passed it", async () => {
  const s = scripted([verdict("gpt-oss-120b", true, true), verdict("gemini-3.8-flash", true, false)]);
  const v = await Critic.reviewDeliveryConsensus(input, s.fn as never);
  assert.equal(v.criteria.find((c) => c.criterion === "B")!.passed, false);
  assert.equal(v.criteria.find((c) => c.criterion === "A")!.passed, true);
});

test("the delivery engine reviews by consensus unless EVOLVE_REVIEW_CONSENSUS=false", async () => {
  const E = await import("../../src/delivery/engine.ts");
  delete process.env.EVOLVE_REVIEW_CONSENSUS;
  assert.notEqual(E.defaultDeps().review, Critic.reviewDelivery);
  process.env.EVOLVE_REVIEW_CONSENSUS = "false";
  assert.equal(E.defaultDeps().review, Critic.reviewDelivery);
  delete process.env.EVOLVE_REVIEW_CONSENSUS;
});
