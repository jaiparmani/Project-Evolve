/**
 * Checkpoints for the iteration state machine: one row per step, with its
 * outcome and how many LLM HTTP requests it made. The cycle's phase changes
 * drive it (see updatePhase in worker/cycle.ts), so every transition is
 * recorded without each phase having to remember to.
 */
import { nanoid } from "nanoid";
import { sqlite } from "../db/index.js";

export type StepStatus = "running" | "succeeded" | "failed" | "skipped";

interface Open { id: string; step: string; startedAt: string }
const open = new Map<string, Open>();

function spentSince(iterationId: string, since: string): number {
  return (sqlite.prepare("SELECT count(*) AS n FROM llm_calls WHERE iteration_id = ? AND created_at >= ? AND status IN ('ok', 'error', 'pending')")
    .get(iterationId, since) as { n: number }).n;
}

export function endStep(iterationId: string, status: Exclude<StepStatus, "running">, detail?: unknown, error?: string | null) {
  const cur = open.get(iterationId);
  if (!cur) return;
  open.delete(iterationId);
  sqlite.prepare("UPDATE iteration_steps SET status = ?, llm_calls = ?, detail = coalesce(?, detail), error = ?, finished_at = ? WHERE id = ?")
    .run(status, spentSince(iterationId, cur.startedAt), detail === undefined ? null : JSON.stringify(detail).slice(0, 4000), error ? error.slice(0, 1000) : null, new Date().toISOString(), cur.id);
}

/** Start a step, closing the previous one as succeeded. Repeating the current step is a no-op. */
export function enterStep(iterationId: string, step: string) {
  const cur = open.get(iterationId);
  if (cur?.step === step) return;
  if (cur) endStep(iterationId, "succeeded");
  const seq = (sqlite.prepare("SELECT coalesce(max(seq), 0) AS n FROM iteration_steps WHERE iteration_id = ?").get(iterationId) as { n: number }).n + 1;
  const row: Open = { id: nanoid(), step, startedAt: new Date().toISOString() };
  sqlite.prepare("INSERT INTO iteration_steps (id, iteration_id, seq, step, status, started_at) VALUES (?, ?, ?, ?, 'running', ?)")
    .run(row.id, iterationId, seq, step, row.startedAt);
  open.set(iterationId, row);
}

/** Record a step that was decided without running (e.g. planning skipped because the brief was complete). */
export function skipStep(iterationId: string, step: string, reason: string) {
  const now = new Date().toISOString();
  const seq = (sqlite.prepare("SELECT coalesce(max(seq), 0) AS n FROM iteration_steps WHERE iteration_id = ?").get(iterationId) as { n: number }).n + 1;
  sqlite.prepare("INSERT INTO iteration_steps (id, iteration_id, seq, step, status, detail, started_at, finished_at) VALUES (?, ?, ?, ?, 'skipped', ?, ?, ?)")
    .run(nanoid(), iterationId, seq, step, JSON.stringify({ reason }), now, now);
}

export function getSteps(iterationId: string) {
  return sqlite.prepare("SELECT * FROM iteration_steps WHERE iteration_id = ? ORDER BY seq").all(iterationId);
}

/** Steps left "running" by a process that died. */
export function recoverOpenSteps(): number {
  return sqlite.prepare("UPDATE iteration_steps SET status = 'failed', error = 'Process stopped during this step', finished_at = ? WHERE status = 'running'")
    .run(new Date().toISOString()).changes;
}
