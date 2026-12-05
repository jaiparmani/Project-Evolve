/**
 * The feature-delivery state machine. Every transition is validated against
 * the allowed edges and persisted (delivery_transitions + the iteration row)
 * before work continues, so a crash leaves an exact record of where it was.
 */
import { sqlite } from "../db/index.js";

export type DeliveryState =
  | "QUEUED"
  | "FEATURE_SELECTED"
  | "FEATURE_PLANNED"
  | "MILESTONE_SELECTED"
  | "IMPLEMENTATION_STARTED"
  | "IMPLEMENTATION_COMPLETED"
  | "TESTING"
  | "VALIDATION_FAILED"
  | "FAILURE_ANALYSIS"
  | "RECOVERY"
  | "SCOPE_REDUCED"
  | "CORRECTION"
  | "RETRY"
  | "CODE_REVIEW"
  | "ACCEPTANCE_CHECK"
  | "COMMIT"
  | "ITERATION_SUCCEEDED"
  | "ITERATION_PARTIAL"
  | "ITERATION_FAILED"
  | "ITERATION_BLOCKED"
  | "RETRY_SCHEDULED"
  | "BUDGET_EXHAUSTED"
  | "CANCELLED"
  | "NO_WORK";

export type IterationStatus =
  | "QUEUED" | "PLANNING" | "IMPLEMENTING" | "TESTING" | "REVIEWING" | "RETRYING" | "RECOVERING"
  | "SUCCEEDED" | "PARTIALLY_SUCCEEDED" | "FAILED" | "BLOCKED" | "BUDGET_EXHAUSTED" | "CANCELLED" | "NO_WORK";

export const TERMINAL: DeliveryState[] = ["ITERATION_SUCCEEDED", "ITERATION_PARTIAL", "ITERATION_FAILED", "ITERATION_BLOCKED", "RETRY_SCHEDULED", "BUDGET_EXHAUSTED", "CANCELLED", "NO_WORK"];

const STATUS_OF: Record<DeliveryState, IterationStatus> = {
  QUEUED: "QUEUED",
  FEATURE_SELECTED: "PLANNING",
  FEATURE_PLANNED: "PLANNING",
  MILESTONE_SELECTED: "PLANNING",
  IMPLEMENTATION_STARTED: "IMPLEMENTING",
  IMPLEMENTATION_COMPLETED: "IMPLEMENTING",
  TESTING: "TESTING",
  VALIDATION_FAILED: "RETRYING",
  FAILURE_ANALYSIS: "RETRYING",
  RECOVERY: "RECOVERING",
  SCOPE_REDUCED: "RECOVERING",
  CORRECTION: "RETRYING",
  RETRY: "RETRYING",
  CODE_REVIEW: "REVIEWING",
  ACCEPTANCE_CHECK: "REVIEWING",
  COMMIT: "REVIEWING",
  ITERATION_SUCCEEDED: "SUCCEEDED",
  ITERATION_PARTIAL: "PARTIALLY_SUCCEEDED",
  ITERATION_FAILED: "FAILED",
  ITERATION_BLOCKED: "BLOCKED",
  RETRY_SCHEDULED: "RETRYING",
  BUDGET_EXHAUSTED: "BUDGET_EXHAUSTED",
  CANCELLED: "CANCELLED",
  NO_WORK: "NO_WORK",
};

/** Agent responsible in each state (shown on the dashboard). */
const AGENT_OF: Partial<Record<DeliveryState, string>> = {
  FEATURE_SELECTED: "orchestrator",
  FEATURE_PLANNED: "architect",
  MILESTONE_SELECTED: "orchestrator",
  IMPLEMENTATION_STARTED: "engineer",
  IMPLEMENTATION_COMPLETED: "engineer",
  TESTING: "quality",
  VALIDATION_FAILED: "quality",
  FAILURE_ANALYSIS: "quality",
  RECOVERY: "recovery",
  SCOPE_REDUCED: "recovery",
  CORRECTION: "engineer",
  RETRY: "orchestrator",
  CODE_REVIEW: "reviewer",
  ACCEPTANCE_CHECK: "quality",
  COMMIT: "orchestrator",
};

const ANY_END: DeliveryState[] = ["ITERATION_FAILED", "ITERATION_BLOCKED", "BUDGET_EXHAUSTED", "CANCELLED", "RETRY_SCHEDULED"];

const EDGES: Record<DeliveryState, DeliveryState[]> = {
  QUEUED: ["FEATURE_SELECTED", "NO_WORK", ...ANY_END],
  FEATURE_SELECTED: ["FEATURE_PLANNED", "MILESTONE_SELECTED", "RETRY", "NO_WORK", ...ANY_END],
  FEATURE_PLANNED: ["MILESTONE_SELECTED", ...ANY_END],
  MILESTONE_SELECTED: ["IMPLEMENTATION_STARTED", ...ANY_END],
  IMPLEMENTATION_STARTED: ["IMPLEMENTATION_COMPLETED", "VALIDATION_FAILED", "RETRY", ...ANY_END],
  IMPLEMENTATION_COMPLETED: ["TESTING", ...ANY_END],
  TESTING: ["VALIDATION_FAILED", "CODE_REVIEW", ...ANY_END],
  VALIDATION_FAILED: ["FAILURE_ANALYSIS", ...ANY_END],
  FAILURE_ANALYSIS: ["CORRECTION", "RECOVERY", "ITERATION_PARTIAL", "RETRY", ...ANY_END],
  RECOVERY: ["CORRECTION", "SCOPE_REDUCED", "ITERATION_PARTIAL", ...ANY_END],
  SCOPE_REDUCED: ["CORRECTION", "ITERATION_PARTIAL", ...ANY_END],
  CORRECTION: ["RETRY", ...ANY_END],
  RETRY: ["IMPLEMENTATION_STARTED", "CODE_REVIEW", "FEATURE_PLANNED", "FEATURE_SELECTED", ...ANY_END],
  CODE_REVIEW: ["ACCEPTANCE_CHECK", "VALIDATION_FAILED", "RETRY", ...ANY_END],
  ACCEPTANCE_CHECK: ["COMMIT", "VALIDATION_FAILED", ...ANY_END],
  COMMIT: ["ITERATION_SUCCEEDED", "VALIDATION_FAILED", ...ANY_END],
  ITERATION_SUCCEEDED: [],
  ITERATION_PARTIAL: [],
  ITERATION_FAILED: [],
  ITERATION_BLOCKED: [],
  RETRY_SCHEDULED: [],
  BUDGET_EXHAUSTED: [],
  CANCELLED: [],
  NO_WORK: [],
};

export class InvalidTransition extends Error {
  constructor(from: DeliveryState, to: DeliveryState) { super(`Invalid delivery transition ${from} → ${to}`); this.name = "InvalidTransition"; }
}

export function canTransition(from: DeliveryState, to: DeliveryState): boolean {
  return EDGES[from]?.includes(to) ?? false;
}

export function statusOf(state: DeliveryState): IterationStatus { return STATUS_OF[state]; }

export function currentState(iterationId: string): DeliveryState | null {
  return ((sqlite.prepare("SELECT state FROM delivery_iterations WHERE id = ?").get(iterationId) as { state: DeliveryState } | undefined)?.state) ?? null;
}

/** Validate, then persist the transition and the iteration's state/status/agent. */
export function transition(iterationId: string, to: DeliveryState, detail?: unknown, extra: Record<string, unknown> = {}) {
  const from = currentState(iterationId) ?? "QUEUED";
  if (from !== to && !canTransition(from, to)) throw new InvalidTransition(from, to);
  const at = new Date().toISOString();
  const cols: Record<string, unknown> = { state: to, status: STATUS_OF[to], agent: AGENT_OF[to] ?? null, ...extra };
  if (TERMINAL.includes(to)) cols.finished_at = at;
  const keys = Object.keys(cols);
  sqlite.transaction(() => {
    sqlite.prepare("INSERT INTO delivery_transitions (iteration_id, from_state, to_state, detail, at) VALUES (?, ?, ?, ?, ?)")
      .run(iterationId, from, to, detail === undefined ? null : (typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 8000), at);
    sqlite.prepare(`UPDATE delivery_iterations SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`)
      .run(...keys.map((k) => { const v = cols[k]; return v === undefined ? null : typeof v === "object" && v !== null ? JSON.stringify(v) : v; }), iterationId);
  })();
}

export function createIteration(id: string, trigger: string) {
  sqlite.prepare("INSERT INTO delivery_iterations (id, trigger, status, state, started_at) VALUES (?, ?, 'QUEUED', 'QUEUED', ?)")
    .run(id, trigger, new Date().toISOString());
  sqlite.prepare("INSERT INTO delivery_transitions (iteration_id, from_state, to_state, detail, at) VALUES (?, NULL, 'QUEUED', ?, ?)")
    .run(id, trigger, new Date().toISOString());
}

export function transitions(iterationId: string) {
  return sqlite.prepare("SELECT from_state, to_state, detail, at FROM delivery_transitions WHERE iteration_id = ? ORDER BY id").all(iterationId);
}

/** Iterations a dead process left mid-flight. */
export function unfinishedIterations(): Array<{ id: string; state: DeliveryState; milestone_id: string | null; feature_id: string | null; attempt: number }> {
  return sqlite.prepare(`SELECT id, state, milestone_id, feature_id, attempt FROM delivery_iterations WHERE state NOT IN (${TERMINAL.map(() => "?").join(",")})`)
    .all(...TERMINAL) as Array<{ id: string; state: DeliveryState; milestone_id: string | null; feature_id: string | null; attempt: number }>;
}
