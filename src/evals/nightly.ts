/**
 * Nightly evals within the free budget. Called after every scheduler slot (the
 * internal timer and the external tick); it starts a run only when:
 *  - evals are on (EVOLVE_EVALS !== "false") and cases exist;
 *  - it is at or past EVOLVE_EVAL_HOUR UTC (default 12, half a day after the
 *    00:00 delivery) and no eval run started today — or there has never been one
 *    (the first boot after deploy takes a baseline);
 *  - no iteration is running and no retry is due;
 *  - the budget can spare the run AND keep EVOLVE_EVAL_RESERVE calls (default 15)
 *    for delivery retries later in the day.
 * The run is never awaited by the caller and never holds the iteration lock.
 */
import { sqlite } from "../db/index.js";
import { childLogger } from "../core/logger.js";
import { canSpend, remainingCalls } from "../llm/budget.js";
import { lockStatus } from "../core/lock.js";
import { loadCases, runEvals, type EvalRunResult } from "./runner.js";

const log = childLogger("evals");
let inFlight: Promise<EvalRunResult> | null = null;

export function evalSettings() {
  return {
    enabled: process.env.EVOLVE_EVALS !== "false",
    hourUtc: Math.min(23, Math.max(0, Number(process.env.EVOLVE_EVAL_HOUR ?? 12))),
    casesPerNight: Math.max(1, Number(process.env.EVOLVE_EVAL_CASES_PER_NIGHT ?? 12)),
    reserveCalls: Math.max(0, Number(process.env.EVOLVE_EVAL_RESERVE ?? 15)),
  };
}

/** Why a nightly run would not start now, or null if it should. Pure apart from DB reads. */
export function nightlyBlocker(now = new Date(), deps: { iterationRunning?: () => boolean; retryDue?: () => boolean; caseCount?: () => number } = {}): string | null {
  const s = evalSettings();
  if (!s.enabled) return "evals are off";
  if (inFlight) return "an eval run is in progress";
  let cases = 0;
  try { cases = deps.caseCount ? deps.caseCount() : loadCases().length; } catch (e) { return `cases unreadable: ${(e as Error).message}`; }
  if (!cases) return "no eval cases";
  const today = now.toISOString().slice(0, 10);
  const last = sqlite.prepare("SELECT started_at FROM eval_runs WHERE trigger IN ('nightly', 'baseline') ORDER BY started_at DESC LIMIT 1").get() as { started_at: string } | undefined;
  if (last) {
    if (now.getUTCHours() < s.hourUtc) return `waiting for ${s.hourUtc}:00 UTC`;
    if (last.started_at.slice(0, 10) === today) return "already ran today";
  }
  const running = deps.iterationRunning ?? (() => lockStatus("iteration").held);
  if (running()) return "an iteration is running";
  const retryDue = deps.retryDue ?? (() => !!sqlite.prepare("SELECT 1 FROM retry_schedule WHERE status = 'pending' AND due_at <= ?").get(now.toISOString()));
  if (retryDue()) return "a delivery retry is due";
  const spend = canSpend();
  if (!spend.ok) return spend.reason;
  const left = remainingCalls(null).day;
  // About 1.5 requests per case (tiny-model discards and retries).
  if (left - Math.ceil(s.casesPerNight * 1.5) < s.reserveCalls) return `keeping ${s.reserveCalls} calls in reserve for delivery (${left} left today)`;
  return null;
}

export function maybeRunNightlyEvals(now = new Date()): Promise<EvalRunResult> | null {
  const blocker = nightlyBlocker(now);
  if (blocker) { log.debug({ blocker }, "Nightly evals not started"); return null; }
  const first = !sqlite.prepare("SELECT 1 FROM eval_runs WHERE trigger IN ('nightly', 'baseline') LIMIT 1").get();
  const trigger = first ? "baseline" : "nightly";
  log.info({ trigger }, "Starting eval run");
  inFlight = runEvals({ trigger, maxCases: evalSettings().casesPerNight });
  const p = inFlight;
  void p.then(async (r) => {
    try { const { scheduleBackup } = await import("../db/persist.js"); scheduleBackup(15_000, "after eval run"); } catch { /* tests */ }
    log.info(r, "Eval run done");
  }).catch((e) => log.error({ error: (e as Error).message }, "Eval run crashed")).finally(() => { if (inFlight === p) inFlight = null; });
  return p;
}
