/** The eval engine: scoring, storage, rotation, budget stops, attribution, nightly gating, replay. */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setupEnv, FakeGateway, type FakeReply } from "./helpers.ts";

setupEnv({ EVOLVE_MAX_REQUESTS_PER_CYCLE: "20", EVOLVE_MAX_CALLS_PER_DAY: "60" });
const gw = new FakeGateway();
const served = (content: string, model: string): FakeReply => ({ status: 200, body: { model, choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } } });

let R: typeof import("../../src/evals/runner.ts");
let N: typeof import("../../src/evals/nightly.ts");
let S: typeof import("../../src/evals/score.ts");
let Replay: typeof import("../../src/evals/replay.ts");
let Budget: typeof import("../../src/llm/budget.ts");
let Router: typeof import("../../src/llm/router.ts");
let sqlite: typeof import("../../src/db/index.ts").sqlite;

before(async () => {
  await gw.start();
  ({ sqlite } = await import("../../src/db/index.ts"));
  R = await import("../../src/evals/runner.ts");
  N = await import("../../src/evals/nightly.ts");
  S = await import("../../src/evals/score.ts");
  Replay = await import("../../src/evals/replay.ts");
  Budget = await import("../../src/llm/budget.ts");
  Router = await import("../../src/llm/router.ts");
});
after(() => gw.stop());
beforeEach(() => {
  gw.reset();
  Budget.closeBreaker("test");
  sqlite.exec("DELETE FROM eval_runs; DELETE FROM eval_results; DELETE FROM llm_calls; DELETE FROM llm_transcripts; DELETE FROM retry_schedule;");
});

const review = (id: string, kind: "good" | "bug") => ({
  id, agent: "review" as const, kind, title: id, source: "synthetic",
  input: { feature: { title: "F", description: "d" }, milestone: { title: "M", description: "d" }, acceptance: ["A"], patch: id },
  expect: kind === "good" ? { approved: true } : { approved: false, mustMention: [["tools/:tool", "static"]] },
});
const verdict = (approved: boolean, feedback = "", model = "gpt-oss-120b") => ({ approved, superficial: false, feedback, criteria: [], model });

test("mentions: every group must match one of its alternatives", () => {
  assert.deepEqual(S.missingMentions("route /tools/:tool/ eats scripts", [["tools/:tool"], ["script", "asset"]]), []);
  assert.deepEqual(S.missingMentions("looks fine", [["201"], ["200"]]), [["201"], ["200"]]);
});

test("a run scores each case, stores results, and the scorecard reports catches and false rejects", async () => {
  const cases = [review("good-1", "good"), review("bug-1", "bug"), review("bug-2", "bug"), review("good-2", "good")];
  const answers: Record<string, ReturnType<typeof verdict>> = {
    "good-1": verdict(true), "good-2": verdict(false, "style nit"),
    "bug-1": verdict(false, "the /tools/:tool/ route swallows static files"), "bug-2": verdict(false, "naming"), // rejected, wrong reason
  };
  const r = await R.runEvals({ trigger: "test", cases, maxCases: 10, deps: { review: async (inp: { patch: string }) => answers[inp.patch] } as never });
  assert.equal(r.status, "completed");
  assert.equal(r.cases, 4);
  assert.equal(r.passed, 2);
  const sc = R.scorecard();
  const a = sc.agents.find((x) => x.agent === "review")!;
  assert.equal(a.scored, 4);
  assert.equal(a.passRate, 50);
  assert.equal(a.bugs, 2); assert.equal(a.caught, 1, "a rejection for the wrong reason is not a catch");
  assert.equal(a.goods, 2); assert.equal(a.falseRejects, 1);
  assert.equal(sc.models[0].model, "gpt-oss-120b");
  assert.equal(sc.failingNow.length, 2);
});

test("least recently run cases go first, interleaved across agents", async () => {
  const cases = [review("r1", "good"), review("r2", "good"), review("r3", "good"),
    { ...review("q1", "good"), agent: "qa" as const, input: {} as never, expect: { works: true } }];
  sqlite.prepare("INSERT INTO eval_results (id, run_id, case_id, agent, kind, passed, created_at) VALUES ('x', 'old', 'r1', 'review', 'good', 1, ?)").run(new Date().toISOString());
  const picked = R.pickCases(cases as never, 3).map((c) => c.id);
  assert.deepEqual(picked, ["q1", "r2", "r3"], "never-run cases first (r1 ran recently), every agent represented");
});

test("a budget stop ends the run; an outage on one case is recorded and not scored", async () => {
  const cases = [review("a", "good"), review("b", "good"), review("c", "good")];
  let n = 0;
  const r = await R.runEvals({ trigger: "test", cases, deps: { review: async () => {
    n++;
    if (n === 1) throw new Budget.LLMCallError("timed out", "unavailable");
    if (n === 2) throw new Budget.LLMCallError("Daily request limit reached", "budget");
    return verdict(true);
  } } as never });
  assert.equal(r.status, "stopped");
  assert.equal(r.errors, 2);
  assert.equal(r.cases, 2, "stopped before the third case");
  assert.equal(R.scorecard().agents[0].scored, 0, "errors are not scored");
});

test("eval calls are logged as eval:<agent> and don't use a delivery agent's cap", async () => {
  gw.reply(served(JSON.stringify({ approved: true, criteria: [] }), "openai/gpt-oss-120b"));
  await Budget.runInIteration({ iterationId: "eval-x", agentPrefix: "eval:" }, () => Router.chatForTask("review", [{ role: "user", content: "x" }], { jsonMode: true }));
  const row = sqlite.prepare("SELECT agent, iteration_id FROM llm_calls").get() as { agent: string; iteration_id: string };
  assert.deepEqual(row, { agent: "eval:review", iteration_id: "eval-x" });
});

test("judgement calls are recorded and can be replayed; only free models may be requested", async () => {
  gw.reply(served(JSON.stringify({ approved: false, criteria: [] }), "openai/gpt-oss-120b"));
  await Router.chatForTask("review", [{ role: "user", content: "review me" }], { jsonMode: true });
  const [t] = Replay.listTranscripts() as Array<{ call_id: string; agent: string }>;
  assert.equal(t.agent, "review");
  gw.reply(served("second opinion", "gemini-3.8-flash"));
  const r = await Replay.replayCall(t.call_id);
  assert.equal(r.original.model, "openai/gpt-oss-120b");
  assert.equal(r.replay.reply, "second opinion");
  assert.match(gw.bodies[gw.bodies.length - 1], /review me/);
  await assert.rejects(Replay.replayCall(t.call_id, "openai/gpt-5"), /free models/);
  // Implement calls (huge prompts) are not recorded.
  gw.reply(served("{}", "m"));
  await Router.chatForTask("implement", [{ role: "user", content: "code" }]);
  assert.equal(Replay.listTranscripts().length, 1);
});

test("nightly: first run is a baseline at any hour; then once a day after the eval hour; delivery comes first", () => {
  const noon = new Date("2026-12-11T12:30:00Z");
  const morning = new Date("2026-12-11T03:00:00Z");
  const idle = { iterationRunning: () => false, retryDue: () => false, caseCount: () => 5 };
  assert.equal(N.nightlyBlocker(morning, idle), null, "never run: a baseline may start now");
  sqlite.prepare("INSERT INTO eval_runs (id, trigger, status, started_at) VALUES ('b', 'baseline', 'completed', '2026-12-10T15:00:00Z')").run();
  assert.match(N.nightlyBlocker(morning, idle) ?? "", /waiting for 12:00/);
  assert.equal(N.nightlyBlocker(noon, idle), null);
  assert.match(N.nightlyBlocker(noon, { ...idle, iterationRunning: () => true }) ?? "", /iteration is running/);
  assert.match(N.nightlyBlocker(noon, { ...idle, retryDue: () => true }) ?? "", /retry is due/);
  sqlite.prepare("INSERT INTO eval_runs (id, trigger, status, started_at) VALUES ('n', 'nightly', 'completed', '2026-12-11T12:05:00Z')").run();
  assert.match(N.nightlyBlocker(noon, idle) ?? "", /already ran today/);
});

test("nightly keeps calls in reserve for delivery", () => {
  const noon = new Date();
  const idle = { iterationRunning: () => false, retryDue: () => false, caseCount: () => 5 };
  const ins = sqlite.prepare("INSERT INTO llm_calls (id, agent, model, attempt, status, created_at) VALUES (?, 'implement', 'm', 1, 'ok', ?)");
  for (let i = 0; i < 40; i++) ins.run(`c${i}`, new Date().toISOString());
  assert.match(N.nightlyBlocker(noon, idle) ?? "", /reserve/);
});
