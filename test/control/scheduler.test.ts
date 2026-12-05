import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setupEnv } from "./helpers.ts";

setupEnv();
let S: typeof import("../../src/core/scheduler.ts");
let L: typeof import("../../src/core/lock.ts");
let B: typeof import("../../src/llm/budget.ts");
let sqlite: typeof import("../../src/db/index.ts").sqlite;

let runs = 0;
let release: (() => void) | null = null;
const runner = async () => {
  runs++;
  if (release === null) return { status: "completed", cycleId: `c${runs}` };
  await new Promise<void>((r) => { release = r; });
  return { status: "completed" };
};

before(async () => {
  ({ sqlite } = await import("../../src/db/index.ts"));
  S = await import("../../src/core/scheduler.ts");
  L = await import("../../src/core/lock.ts");
  B = await import("../../src/llm/budget.ts");
  S.startScheduler(runner);
});

beforeEach(() => {
  runs = 0;
  release = null;
  sqlite.exec("DELETE FROM scheduler_runs; DELETE FROM locks; DELETE FROM system_config; DELETE FROM llm_calls;");
});

test("the scheduler is disabled by default and a disabled slot runs nothing", async () => {
  assert.equal(S.getSchedulerSettings().enabled, false);
  const out = await S.runIteration("schedule");
  assert.equal(out.status, "skipped");
  assert.equal(runs, 0);
});

test("one iteration per slot, however many triggers arrive", async () => {
  S.setSchedulerSettings({ enabled: true });
  const outs = await Promise.all([S.runIteration("schedule"), S.runIteration("external"), S.runIteration("external")]);
  assert.equal(runs, 1);
  assert.equal(outs.filter((o) => o.status === "ran").length, 1);
  assert.equal(outs.filter((o) => o.status === "duplicate").length, 2);
  const again = await S.runIteration("schedule");
  assert.equal(again.status, "duplicate");
  assert.equal(runs, 1);
  S.setSchedulerSettings({ enabled: false });
});

test("an open breaker skips the slot without calling the runner", async () => {
  S.setSchedulerSettings({ enabled: true });
  B.openBreaker("test outage");
  const out = await S.runIteration("schedule");
  assert.equal(out.status, "skipped");
  assert.match(out.reason ?? "", /breaker/i);
  assert.equal(runs, 0);
  B.closeBreaker("test");
  S.setSchedulerSettings({ enabled: false });
});

test("a manual run is refused while another iteration holds the lock", async () => {
  assert.ok(L.acquireLock(L.ITERATION_LOCK, "other", 60_000, "other-process"));
  const out = await S.runIteration("manual");
  assert.equal(out.status, "skipped");
  assert.match(out.reason ?? "", /Another iteration/);
  assert.equal(runs, 0);
});

test("a manual run releases the lock when it finishes", async () => {
  const out = await S.runIteration("manual");
  assert.equal(out.status, "ran");
  assert.equal(runs, 1);
  assert.equal(L.lockStatus(L.ITERATION_LOCK).held, false);
});

test("slot keys are stable within a slot and change at the boundary", () => {
  const t = Date.UTC(2026, 11, 5, 10, 59, 59);
  assert.equal(S.slotKey(t, 60), S.slotKey(Date.UTC(2026, 11, 5, 10, 0, 0), 60));
  assert.notEqual(S.slotKey(t, 60), S.slotKey(t + 1000, 60));
  assert.equal(S.nextSlotStart(t, 60), Date.UTC(2026, 11, 5, 11, 0, 0));
  assert.throws(() => S.setSchedulerSettings({ intervalMinutes: 5 }));
});

test("lock: only one holder at a time; an expired lease can be taken over", () => {
  assert.ok(L.acquireLock("t", "a", 60_000, "p1"));
  assert.equal(L.acquireLock("t", "b", 60_000, "p2"), false);
  assert.ok(L.acquireLock("t", "a", 60_000, "p1"), "re-entrant for the same holder");
  assert.equal(L.renewLock("t", 60_000, "p2"), false);
  sqlite.prepare("UPDATE locks SET lease_until = ? WHERE name = 't'").run(new Date(Date.now() - 1000).toISOString());
  assert.ok(L.acquireLock("t", "b", 60_000, "p2"), "expired lease is free");
  assert.equal(L.lockStatus("t").holder, "p2");
  L.releaseLock("t", "p1");
  assert.equal(L.lockStatus("t").holder, "p2", "a stale holder can't release someone else's lock");
});

test("lock: a second run in the same process can neither take nor release the running one's lock", () => {
  sqlite.prepare("DELETE FROM locks WHERE name = 'same'").run();
  assert.ok(L.acquireLock("same", "manual:1", 60_000, "proc"));
  assert.equal(L.acquireLock("same", "retry:abc", 60_000, "proc"), false, "a retry tick must not take over a manual run's lock");
  L.releaseLock("same", "proc", "retry:abc");
  assert.equal(L.lockStatus("same").iterationId, "manual:1", "nor release it");
  assert.equal(L.lockStatus("same").held, true);
  assert.equal(L.renewLock("same", 60_000, "proc", "retry:abc"), false);
  assert.ok(L.renewLock("same", 60_000, "proc", "manual:1"));
  L.releaseLock("same", "proc", "manual:1");
  assert.equal(L.lockStatus("same").held, false);
});

test("abandoned runs are marked on boot when no live lock exists", () => {
  sqlite.prepare("INSERT INTO scheduler_runs (slot_key, trigger, status, started_at) VALUES ('x', 'schedule', 'running', ?)").run(new Date().toISOString());
  assert.equal(S.recoverAbandonedRuns(), 1);
  assert.equal((sqlite.prepare("SELECT status FROM scheduler_runs WHERE slot_key = 'x'").get() as { status: string }).status, "abandoned");
});

test("one scheduled run per day: later slots skip, but retries and manual runs still go", async () => {
  S.setSchedulerSettings({ enabled: true, maxRunsPerDay: 1 });
  const now = Date.now();
  // Today's scheduled run already happened in an earlier slot.
  sqlite.prepare("INSERT INTO scheduler_runs (slot_key, trigger, status, started_at) VALUES ('slot:earlier', 'schedule', 'failed', ?)").run(new Date(now - 60_000).toISOString());
  // Skips and no-work ticks never count.
  sqlite.prepare("INSERT INTO scheduler_runs (slot_key, trigger, status, started_at) VALUES ('slot:skip', 'external', 'skipped', ?)").run(new Date(now - 50_000).toISOString());
  assert.equal(S.scheduledRunsToday(now), 1);

  const out = await S.runIteration("schedule");
  assert.equal(out.status, "skipped");
  assert.match(out.reason ?? "", /Daily run limit/);
  assert.equal(runs, 0);

  const manual = await S.runIteration("manual");
  assert.equal(manual.status, "ran");
  assert.equal(runs, 1);
  assert.equal(S.scheduledRunsToday(), 1, "a manual run is not a scheduled run");

  S.setSchedulerSettings({ maxRunsPerDay: 0 });
  assert.equal(S.getSchedulerSettings().maxRunsPerDay, 0);
  assert.throws(() => S.setSchedulerSettings({ maxRunsPerDay: -1 }));
  S.setSchedulerSettings({ enabled: false, maxRunsPerDay: 1 });
});
