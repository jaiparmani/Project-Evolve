import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { setupEnv, FakeGateway, okReply, errorReply, quotaReply } from "./helpers.ts";

setupEnv();
const gw = new FakeGateway();
let B: typeof import("../../src/llm/budget.ts");
let Q: typeof import("../../src/llm/quota.ts");
let sqlite: typeof import("../../src/db/index.ts").sqlite;

const msgs = [{ role: "user" as const, content: "hello" }];

before(async () => {
  await gw.start();
  B = await import("../../src/llm/budget.ts");
  Q = await import("../../src/llm/quota.ts");
  ({ sqlite } = await import("../../src/db/index.ts"));
});
after(() => gw.stop());

beforeEach(() => {
  gw.reset();
  Q.clearQuotaPause();
  sqlite.exec("DELETE FROM llm_calls; DELETE FROM system_config;");
  B.closeBreaker("test");
});

const ledger = (status?: string) =>
  (sqlite.prepare(`SELECT count(*) AS n FROM llm_calls ${status ? "WHERE status = ?" : ""}`).get(...(status ? [status] : [])) as { n: number }).n;

test("a successful call makes exactly one HTTP request and records it", async () => {
  gw.reply(okReply("hi"));
  const r = await B.budgetedCall("plan", msgs);
  assert.equal(r.content, "hi");
  assert.equal(gw.requests, 1);
  assert.equal(ledger("ok"), 1);
});

test("a quota 429 is never retried, and the next call is refused without any HTTP request", async () => {
  gw.reply(quotaReply());
  await assert.rejects(B.budgetedCall("plan", msgs), (e: any) => e.kind === "quota" && e.scope === "global");
  assert.equal(gw.requests, 1);
  assert.equal(B.breakerStatus().view, "open");

  await assert.rejects(B.budgetedCall("plan", msgs), (e: any) => B.isGlobalLLMStop(e));
  assert.equal(gw.requests, 1, "no request may reach the gateway while paused");
  assert.equal(ledger("refused"), 1);
  assert.equal(B.canSpend().ok, false);
});

test("a non-quota 429 is not retried in-call, is marked 429, and opens the breaker only after repeated failures", async () => {
  gw.reply(errorReply(429, { error: { message: "slow down" } }));
  await assert.rejects(B.budgetedCall("plan", msgs), (e: any) => e.kind === "unavailable" && e.httpStatus === 429);
  assert.equal(gw.requests, 1, "never retried inside the call");
  assert.equal(B.breakerStatus().view, "closed", "one rate limit is transient");
  gw.reply(errorReply(429), errorReply(429));
  await assert.rejects(B.budgetedCall("plan", msgs));
  await assert.rejects(B.budgetedCall("plan", msgs));
  assert.equal(B.breakerStatus().view, "open", "three in a row open the breaker");
});

test("a 5xx is retried once and then succeeds: two HTTP requests", async () => {
  gw.reply(errorReply(500), okReply("ok"));
  const r = await B.budgetedCall("plan", msgs);
  assert.equal(r.content, "ok");
  assert.equal(gw.requests, 2);
  assert.equal(B.breakerStatus().consecutiveFailures, 0, "success resets the failure count");
});

test("a 4xx (not 429) is not retried", async () => {
  gw.reply(errorReply(400));
  await assert.rejects(B.budgetedCall("plan", msgs));
  assert.equal(gw.requests, 1);
});

test("repeated failures open the breaker, after which nothing reaches the gateway", async () => {
  gw.reply(errorReply(503), errorReply(503), errorReply(503), errorReply(503));
  await assert.rejects(B.budgetedCall("plan", msgs)); // 2 requests, 2 failures
  await assert.rejects(B.budgetedCall("plan", msgs)); // 3rd failure opens it; no retry after
  assert.equal(B.breakerStatus().view, "open");
  const before = gw.requests;
  assert.ok(before <= 4);
  await assert.rejects(B.budgetedCall("plan", msgs), (e: any) => e.kind === "breaker");
  assert.equal(gw.requests, before);
});

test("invalid JSON is re-asked once: two HTTP requests in total", async () => {
  gw.reply(okReply("not json at all"), okReply('{"answer": 42}'));
  const r = await B.budgetedCall<{ answer: number }>("plan", msgs, { jsonMode: true });
  assert.equal(r.data.answer, 42);
  assert.equal(gw.requests, 2);
});

test("invalid JSON twice fails the iteration, not the whole engine", async () => {
  gw.reply(okReply("nope"), okReply("still nope"));
  await assert.rejects(B.budgetedCall("plan", msgs, { jsonMode: true }), (e: any) => e.kind === "invalid_response" && !B.isGlobalLLMStop(e));
  assert.equal(gw.requests, 2);
});

test("an iteration can never make more than 6 HTTP requests", async () => {
  for (let i = 0; i < 20; i++) gw.reply(okReply("x"));
  let refused = 0;
  await B.runInIteration({ iterationId: "it-1" }, async () => {
    for (let i = 0; i < 10; i++) {
      try { await B.budgetedCall("implement", msgs); } catch (e: any) { assert.equal(e.kind, "budget"); assert.equal(e.scope, "iteration"); refused++; }
    }
    assert.equal(B.remainingIterationCalls(), 0);
  });
  assert.equal(gw.requests, 6);
  assert.equal(refused, 4);
});

test("retries count toward the iteration limit", async () => {
  for (let i = 0; i < 10; i++) gw.reply(errorReply(500), okReply("x"));
  await B.runInIteration({ iterationId: "it-2" }, async () => {
    for (let i = 0; i < 5; i++) { try { await B.budgetedCall("implement", msgs); } catch { /* expected after the cap */ } }
  });
  assert.ok(gw.requests <= 6, `made ${gw.requests} requests`);
});

test("the daily request cap refuses with zero HTTP requests", async () => {
  B.setPolicy({ maxCallsPerDay: 2 });
  gw.reply(okReply("a"), okReply("b"), okReply("c"));
  await B.budgetedCall("plan", msgs);
  await B.budgetedCall("plan", msgs);
  await assert.rejects(B.budgetedCall("plan", msgs), (e: any) => e.kind === "budget" && e.scope === "global");
  assert.equal(gw.requests, 2);
  assert.equal(B.canSpend().ok, false);
});

test("a cancelled iteration makes no request", async () => {
  const ac = new AbortController();
  ac.abort();
  await B.runInIteration({ iterationId: "it-3", signal: ac.signal }, async () => {
    await assert.rejects(B.budgetedCall("plan", msgs));
  });
  assert.equal(gw.requests, 0);
});

test("the policy can't be set to allow more than 3 attempts per call", () => {
  B.setPolicy({ maxAttemptsPerCall: 10 });
  assert.equal(B.getPolicy().maxAttemptsPerCall, 3);
});

test("per-phase iteration caps can be raised and are saved with the policy", () => {
  const before = B.getPolicy().agentIterationCaps.implement;
  assert.ok(before >= 10, "one phase may use several requests by default");
  B.setPolicy({ agentIterationCaps: { implement: 25 } });
  assert.equal(B.getPolicy().agentIterationCaps.implement, 25);
  assert.equal(B.getPolicy().agentIterationCaps.review, B.defaultPolicy().agentIterationCaps.review, "other phases keep their caps");
  assert.throws(() => B.setPolicy({ agentIterationCaps: { implement: -1 } }));
});

test("implement calls ask the gateway for a strong model; overrides are saved per task", async () => {
  const R = await import("../../src/llm/router.ts");
  sqlite.exec("DELETE FROM system_config WHERE key = 'llm_task_models'");
  assert.equal(R.gatewayTaskModels().implement, R.DEFAULT_GATEWAY_TASK_MODELS.implement);
  assert.equal(R.gatewayTaskModels().plan, undefined, "other tasks let the gateway choose");
  R.setGatewayTaskModels({ review: "some/model:free", implement: "" });
  assert.equal(R.gatewayTaskModels().review, "some/model:free");
  assert.equal(R.gatewayTaskModels().implement, undefined, "an empty string hands the choice back to the gateway");
  R.setGatewayTaskModels({ implement: null });
  assert.equal(R.gatewayTaskModels().implement, R.DEFAULT_GATEWAY_TASK_MODELS.implement);
  assert.throws(() => R.setGatewayTaskModels({ nope: "x" }));
  assert.throws(() => R.setGatewayTaskModels({ plan: "has space" }));
  sqlite.exec("DELETE FROM system_config WHERE key = 'llm_task_models'");
});
