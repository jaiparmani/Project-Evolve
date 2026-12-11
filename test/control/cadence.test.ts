/** The one-time move to 3 runs a day (every 8 hours) with budget limits raised to fit. */
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setupEnv } from "./helpers.ts";

setupEnv();
let C: typeof import("../../src/core/cadence.ts");
let S: typeof import("../../src/core/scheduler.ts");
let B: typeof import("../../src/llm/budget.ts");
let sqlite: typeof import("../../src/db/index.ts").sqlite;
before(async () => {
  ({ sqlite } = await import("../../src/db/index.ts"));
  C = await import("../../src/core/cadence.ts"); S = await import("../../src/core/scheduler.ts"); B = await import("../../src/llm/budget.ts");
});
beforeEach(() => sqlite.exec("DELETE FROM system_config;"));

test("from the old default (hourly slots, 1 run a day): 3 runs a day every 8 hours, limits raised, once", () => {
  S.setSchedulerSettings({ enabled: true, intervalMinutes: 60, maxRunsPerDay: 1 });
  B.setPolicy({ maxCallsPerDay: 60, maxTokensPerDay: 1_200_000, maxTokensPerMonth: 8_000_000 });
  assert.equal(C.applyCadence(), "3 runs a day, every 8 hours");
  assert.deepEqual(S.getSchedulerSettings(), { enabled: true, intervalMinutes: 480, maxRunsPerDay: 3 });
  const p = B.getPolicy();
  assert.deepEqual([p.maxCallsPerDay, p.maxTokensPerDay, p.maxTokensPerMonth, p.agentDailyCaps.implement, p.agentDailyCaps.review], [110, 2_500_000, 30_000_000, 80, 80]);
  assert.equal(p.maxUsdPerDay, 0, "still $0");
  assert.equal(new Date(S.nextSlotStart(Date.parse("2026-12-11T09:30:00Z"), 480)).toISOString(), "2026-12-11T16:00:00.000Z");
  S.setSchedulerSettings({ maxRunsPerDay: 2 });
  assert.equal(C.applyCadence(), null, "runs once");
  assert.equal(S.getSchedulerSettings().maxRunsPerDay, 2);
});

test("a schedule chosen in the dashboard is left alone, and limits are never lowered", () => {
  S.setSchedulerSettings({ enabled: true, intervalMinutes: 120, maxRunsPerDay: 6 });
  assert.match(C.applyCadence()!, /left as chosen/);
  assert.deepEqual(S.getSchedulerSettings(), { enabled: true, intervalMinutes: 120, maxRunsPerDay: 6 });
  sqlite.exec("DELETE FROM system_config;");
  S.setSchedulerSettings({ enabled: true, intervalMinutes: 60, maxRunsPerDay: 1 });
  B.setPolicy({ maxCallsPerDay: 500 });
  C.applyCadence();
  assert.equal(B.getPolicy().maxCallsPerDay, 500);
});
