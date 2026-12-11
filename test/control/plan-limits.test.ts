/**
 * The planner's size rules are enforced in code: a plan with oversized
 * milestones is sent back once with what is wrong, and the better plan is kept.
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setupEnv, FakeGateway, type FakeReply } from "./helpers.ts";

setupEnv({ EVOLVE_MAX_REQUESTS_PER_CYCLE: "20" });
const gw = new FakeGateway();
const served = (data: unknown): FakeReply => ({ status: 200, body: { model: "openai/gpt-oss-120b", choices: [{ message: { content: JSON.stringify(data) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } } });

let A: typeof import("../../src/agents/architect.ts");
let Budget: typeof import("../../src/llm/budget.ts");
let sqlite: typeof import("../../src/db/index.ts").sqlite;
before(async () => {
  await gw.start();
  ({ sqlite } = await import("../../src/db/index.ts"));
  Budget = await import("../../src/llm/budget.ts");
  A = await import("../../src/agents/architect.ts");
});
after(() => gw.stop());
beforeEach(() => { gw.reset(); Budget.closeBreaker("test"); sqlite.exec("DELETE FROM llm_calls;"); });

const ms = (files: number, criteria = 3, title = "M") => ({
  title, description: "d", layers: ["backend"], subtasks: ["s"],
  acceptance: Array.from({ length: criteria }, (_, i) => `c${i}`), testPlan: ["t"],
  files: { create: Array.from({ length: files }, (_, i) => `src/f${i}.ts`), modify: [] },
});
const ctx = { files: [], scripts: {}, dependencies: [], testConvention: "node:test", outline: "" };
const feature = { title: "Kanban", description: "drag and drop board" };

test("limit check names oversized milestones, wrong criteria counts and missing tests", () => {
  assert.deepEqual(A.planLimitProblems({ milestones: [ms(3), ms(2)] }), []);
  assert.deepEqual(A.planLimitProblems({ tooSmall: true }), []);
  const p = A.planLimitProblems({ milestones: [ms(9), ms(2, 6), { ...ms(1), testPlan: [] }] });
  assert.deepEqual(p, ["milestone 1 touches 9 files (at most 4)", "milestone 2 has 6 acceptance criteria (want 1-4)", "milestone 3 has no test plan"]);
  assert.match(A.planLimitProblems({ milestones: Array.from({ length: 7 }, () => ms(1)) })[0], /7 milestones/);
});

test("an oversized plan is sent back once with its problems; the corrected plan is used", async () => {
  gw.reply(served({ milestones: [ms(9, 3, "Big")] }), served({ milestones: [ms(4, 3, "Board"), ms(3, 2, "Drag"), ms(2, 3, "Persist")] }));
  const plan = await A.planFeature(feature, ctx);
  assert.deepEqual(plan.milestones.map((m) => m.title), ["Board", "Drag", "Persist"]);
  assert.equal(gw.requests, 2);
  const msgs = (JSON.parse(gw.bodies[1]) as { messages: Array<{ role: string; content: string }> }).messages;
  assert.equal(msgs.at(-2)?.role, "assistant");
  assert.match(msgs.at(-1)!.content, /milestone 1 touches 9 files/);
});

test("a good plan costs one call; a worse correction is ignored", async () => {
  gw.reply(served({ milestones: [ms(2), ms(3)] }));
  assert.equal((await A.planFeature(feature, ctx)).milestones.length, 2);
  assert.equal(gw.requests, 1);

  gw.reset();
  gw.reply(served({ milestones: [ms(5, 3, "First")] }), served({ milestones: [ms(9), ms(8)] }));
  assert.deepEqual((await A.planFeature(feature, ctx)).milestones.map((m) => m.title), ["First"]);
});
