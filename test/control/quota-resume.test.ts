/**
 * A gateway "quota used up" reply without a reset time still ends with a known
 * time to resume (Dec 2026: two runs stopped for the whole day instead).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { setupEnv, FakeGateway } from "./helpers.ts";

setupEnv({ EVOLVE_MAX_REQUESTS_PER_CYCLE: "20" });
const gw = new FakeGateway();
let Budget: typeof import("../../src/llm/budget.ts");
let Quota: typeof import("../../src/llm/quota.ts");
before(async () => { await gw.start(); Budget = await import("../../src/llm/budget.ts"); Quota = await import("../../src/llm/quota.ts"); });
after(() => gw.stop());

test("a quota 429 with no reset time carries the pause's end, so the engine can schedule a resume", async () => {
  gw.reply({ status: 429, body: { error: { code: "rate_limited", message: "The upstream provider's request quota is used up. (Tried 6 keys: 2 rate limited, 2 provider unavailable, 2 failed.)" } } });
  const t0 = Date.now();
  const err = await Budget.budgetedCall("implement", [{ role: "user", content: "x" }]).then(() => null, (e) => e);
  assert.ok(err instanceof Budget.LLMCallError);
  assert.equal(err.kind, "quota");
  assert.ok(err.resetAt, "resetAt is set");
  const wait = Date.parse(err.resetAt) - t0;
  assert.ok(wait > 25 * 60_000 && wait < 35 * 60_000, `about 30 minutes, got ${wait}`);
  assert.equal(err.resetAt, Quota.quotaPause()?.until);
  Quota.clearQuotaPause(); Budget.closeBreaker("test");
});
