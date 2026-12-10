/**
 * Iteration scheduler. Replaces the old back-to-back loop.
 *
 *  - Disabled by default; enabling it is an explicit operator action.
 *  - One iteration per wall-clock slot (default: hourly). The slot key is the
 *    primary key of scheduler_runs, so duplicate triggers (timer + external
 *    cron, two processes) cannot run the same slot twice.
 *  - Before anything runs it checks, with DB reads only: enabled, deploy in
 *    progress, LLM breaker/quota/daily budget, daily cycle cap. A slot that
 *    can't run is recorded as skipped and costs zero LLM calls.
 *  - Runs hold the DB-backed iteration lock (renewed by a heartbeat).
 *  - Missed slots are never replayed: after downtime it runs at most once.
 */
import { sqlite } from "../db/index.js";
import { config } from "./config.js";
import { childLogger } from "./logger.js";
import { acquireLock, releaseLock, renewLock, lockStatus, ITERATION_LOCK } from "./lock.js";
import { canSpend } from "../llm/budget.js";
import { getOperatingMode } from "./modes.js";
import { dueRetry, nextRetry } from "../delivery/retry.js";

const log = childLogger("scheduler");

export type Trigger = "schedule" | "external" | "manual" | "retry";

export interface RunResult { cycleId?: string; status?: string; error?: string }
export type Runner = () => Promise<RunResult | void>;

export interface RunOutcome {
  slotKey: string;
  status: "ran" | "skipped" | "duplicate";
  reason?: string;
  result?: RunResult;
}

export interface SchedulerSettings {
  enabled: boolean;
  intervalMinutes: number;
  /** Scheduled runs per UTC day; 0 = no limit. Retries and manual runs don't count. */
  maxRunsPerDay: number;
}

const SETTINGS_KEY = "scheduler";
const NEXT_KEY = "scheduler_next_run_at";

function getConfig(key: string): string | null {
  const row = sqlite.prepare("SELECT value FROM system_config WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}
function putConfig(key: string, value: string) {
  sqlite.prepare("INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .run(key, value, new Date().toISOString());
}

export function getSchedulerSettings(): SchedulerSettings {
  const fallback = { enabled: false, intervalMinutes: config.scheduler.intervalMinutes, maxRunsPerDay: config.evolution.maxCyclesPerDay };
  const raw = getConfig(SETTINGS_KEY);
  if (!raw) return fallback;
  try {
    const s = JSON.parse(raw) as Partial<SchedulerSettings>;
    const interval = Number(s.intervalMinutes);
    const perDay = Number(s.maxRunsPerDay);
    return {
      enabled: s.enabled === true,
      intervalMinutes: Number.isFinite(interval) && interval >= 15 ? Math.floor(interval) : fallback.intervalMinutes,
      maxRunsPerDay: s.maxRunsPerDay !== undefined && Number.isFinite(perDay) && perDay >= 0 ? Math.floor(perDay) : fallback.maxRunsPerDay,
    };
  } catch { return fallback; }
}

export function setSchedulerSettings(patch: Partial<SchedulerSettings>): SchedulerSettings {
  const cur = getSchedulerSettings();
  const next: SchedulerSettings = {
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : cur.enabled,
    intervalMinutes: patch.intervalMinutes !== undefined ? Math.floor(Number(patch.intervalMinutes)) : cur.intervalMinutes,
    maxRunsPerDay: patch.maxRunsPerDay !== undefined ? Math.floor(Number(patch.maxRunsPerDay)) : cur.maxRunsPerDay,
  };
  if (!Number.isFinite(next.intervalMinutes) || next.intervalMinutes < 15) throw new Error("intervalMinutes must be at least 15");
  if (!Number.isFinite(next.maxRunsPerDay) || next.maxRunsPerDay < 0) throw new Error("maxRunsPerDay must be 0 (no limit) or more");
  putConfig(SETTINGS_KEY, JSON.stringify(next));
  if (next.enabled) setNextRunAt(nextSlotStart(Date.now(), next.intervalMinutes));
  else sqlite.prepare("DELETE FROM system_config WHERE key = ?").run(NEXT_KEY);
  log.info(next, "Scheduler settings changed");
  arm();
  return next;
}

// ---------- Slots ----------

export function slotStart(ms: number, intervalMinutes: number): number {
  const size = intervalMinutes * 60_000;
  return Math.floor(ms / size) * size;
}
export function nextSlotStart(ms: number, intervalMinutes: number): number {
  return slotStart(ms, intervalMinutes) + intervalMinutes * 60_000;
}
export function slotKey(ms: number, intervalMinutes: number): string {
  return `slot:${intervalMinutes}m:${new Date(slotStart(ms, intervalMinutes)).toISOString()}`;
}

function getNextRunAt(): number | null {
  const v = getConfig(NEXT_KEY);
  const t = v ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : null;
}
function setNextRunAt(ms: number) { putConfig(NEXT_KEY, new Date(ms).toISOString()); }

// ---------- Running ----------

let runner: Runner | null = null;
let deployHold: () => boolean = () => false;
let timer: ReturnType<typeof setTimeout> | null = null;

/** Wire the scheduler to the iteration runner and start the timer (if enabled). */
export function startScheduler(r: Runner, opts: { holdForDeploy?: () => boolean } = {}) {
  runner = r;
  if (opts.holdForDeploy) deployHold = opts.holdForDeploy;
  arm();
  const s = getSchedulerSettings();
  log.info({ ...s, nextRunAt: s.enabled ? new Date(getNextRunAt() ?? 0).toISOString() : null }, s.enabled ? "Scheduler started" : "Scheduler is disabled — no iterations will run until it is enabled");
}

export function stopScheduler() {
  if (timer) clearTimeout(timer);
  timer = null;
  runner = null;
}

function arm() {
  if (timer) { clearTimeout(timer); timer = null; }
  if (!runner) return;
  const s = getSchedulerSettings();
  if (!s.enabled) return;
  let next = getNextRunAt();
  if (next === null) { next = nextSlotStart(Date.now(), s.intervalMinutes); setNextRunAt(next); }
  // A durable retry (delivery engine) wakes the scheduler before the next slot.
  const retry = nextRetry();
  if (retry) next = Math.min(next, Math.max(Date.parse(retry.due_at), Date.now() + 5_000));
  // A slot missed while the process was down runs once, shortly after boot; never more.
  const delay = Math.max(next - Date.now(), 5_000);
  timer = setTimeout(onTimer, Math.min(delay, 2_147_000_000));
  timer.unref?.();
}

async function onTimer() {
  timer = null;
  const s = getSchedulerSettings();
  try {
    if (s.enabled) await runIteration("schedule");
  } catch (e) {
    log.error({ error: (e as Error).message }, "Scheduled iteration crashed");
  } finally {
    void import("../evals/nightly.js").then((m) => m.maybeRunNightlyEvals()).catch(() => undefined);
    if (getSchedulerSettings().enabled) setNextRunAt(nextSlotStart(Date.now(), getSchedulerSettings().intervalMinutes));
    arm();
  }
}

/** Scheduled runs that actually started today (retries, manual runs, skips and no-work ticks excluded). */
export function scheduledRunsToday(now = Date.now()): number {
  const start = new Date(now); start.setUTCHours(0, 0, 0, 0);
  return (sqlite.prepare(
    `SELECT count(*) AS n FROM scheduler_runs WHERE started_at >= ? AND trigger != 'manual' AND slot_key NOT LIKE 'retry:%'
       AND status NOT IN ('skipped', 'checking', 'duplicate', 'no_work')`
  ).get(new Date(start).toISOString()) as { n: number }).n;
}

function finish(slot: string, status: string, reason: string | null, cycleId: string | null = null) {
  sqlite.prepare("UPDATE scheduler_runs SET status = ?, reason = ?, cycle_id = coalesce(?, cycle_id), finished_at = ? WHERE slot_key = ?")
    .run(status, reason, cycleId, new Date().toISOString(), slot);
}

/**
 * Try to run one iteration now. Scheduled and external triggers share the
 * current slot (one run per slot); manual runs get their own key but pass
 * the same lock and budget checks.
 */
export async function runIteration(trigger: Trigger): Promise<RunOutcome> {
  if (!runner) throw new Error("Scheduler has no runner");
  const settings = getSchedulerSettings();
  const now = Date.now();
  // A due retry gets its own key, so it runs even when this slot was used,
  // and still only once (the key is the primary key).
  const retry = trigger !== "manual" ? dueRetry(now) : null;
  const slot = trigger === "manual" ? `manual:${new Date(now).toISOString()}` : retry ? `retry:${retry.id}` : slotKey(now, settings.intervalMinutes);

  // Claim the slot first: a second trigger for the same slot stops here.
  const claimed = sqlite.prepare("INSERT OR IGNORE INTO scheduler_runs (slot_key, trigger, status, started_at) VALUES (?, ?, 'checking', ?)")
    .run(slot, trigger, new Date(now).toISOString()).changes === 1;
  if (!claimed) return { slotKey: slot, status: "duplicate", reason: "This slot was already handled" };

  const skip = (reason: string): RunOutcome => {
    finish(slot, "skipped", reason);
    log.info({ slot, trigger, reason }, "Iteration skipped");
    return { slotKey: slot, status: "skipped", reason };
  };

  if (trigger !== "manual" && !settings.enabled) return skip("Scheduler is disabled");
  if (trigger !== "manual" && getOperatingMode() === "paused") return skip("Operating mode is paused");
  if (deployHold()) return skip("A deploy is in progress");
  const spend = canSpend();
  if (!spend.ok) return skip(`${spend.reason}${spend.until ? ` (until ${spend.until})` : ""}`);
  const cap = settings.maxRunsPerDay;
  if (trigger !== "manual" && !retry && cap > 0 && scheduledRunsToday(now) >= cap) {
    return skip(`Daily run limit reached (${cap} scheduled run${cap === 1 ? "" : "s"} per day)`);
  }

  const leaseMs = config.scheduler.leaseMinutes * 60_000;
  if (!acquireLock(ITERATION_LOCK, slot, leaseMs)) {
    return skip(`Another iteration is running (${lockStatus(ITERATION_LOCK).iterationId ?? "unknown"})`);
  }

  sqlite.prepare("UPDATE scheduler_runs SET status = 'running' WHERE slot_key = ?").run(slot);
  const heartbeat = setInterval(() => {
    if (!renewLock(ITERATION_LOCK, leaseMs, undefined, slot)) log.error({ slot }, "Lost the iteration lock while running");
  }, 60_000);
  heartbeat.unref?.();

  log.info({ slot, trigger }, "Iteration starting");
  try {
    const result = (await runner()) || {};
    const label = result.status === "completed" ? "succeeded" : result.status === "no_work" ? "no_work" : result.status === "partial" ? "partial" : "failed";
    finish(slot, label, result.error ? String(result.error).slice(0, 500) : result.status ?? null, result.cycleId ?? null);
    return { slotKey: slot, status: "ran", result };
  } catch (e) {
    finish(slot, "failed", (e as Error).message.slice(0, 500));
    throw e;
  } finally {
    clearInterval(heartbeat);
    releaseLock(ITERATION_LOCK, undefined, slot);
  }
}

/** On boot: runs left "running"/"checking" by a dead process are marked abandoned (if no live lock). */
export function recoverAbandonedRuns(): number {
  if (lockStatus(ITERATION_LOCK).held) return 0;
  return sqlite.prepare("UPDATE scheduler_runs SET status = 'abandoned', reason = 'Process stopped while it was running', finished_at = ? WHERE status IN ('running', 'checking')")
    .run(new Date().toISOString()).changes;
}

export function schedulerStatus() {
  const s = getSchedulerSettings();
  const next = getNextRunAt();
  const recent = sqlite.prepare("SELECT * FROM scheduler_runs ORDER BY started_at DESC LIMIT 10").all();
  return {
    ...s,
    nextRunAt: s.enabled && next ? new Date(next).toISOString() : null,
    lock: lockStatus(ITERATION_LOCK),
    recent,
  };
}
