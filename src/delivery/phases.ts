/**
 * Turns an iteration's raw records (state transitions, attempts, LLM requests)
 * into the phases a person follows on the homepage: what each phase did, what
 * it produced, and its log lines.
 */

export type PhaseStatus = "done" | "running" | "failed" | "pending";

export interface PhaseLog { at: string; level: "info" | "warn" | "error"; text: string }

export interface Phase {
  key: string;
  name: string;
  agent: string;
  status: PhaseStatus;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  summary: string;
  output: string[];
  logs: PhaseLog[];
}

export interface TransitionRow { from_state: string | null; to_state: string; detail: string | null; at: string }
export interface AttemptRow { attempt: number; operation: string; status: string; failure_class: string | null; error: string | null; root_cause: string | null; strategy: string | null; started_at: string; finished_at: string | null }
export interface LlmRow { agent: string; model?: string | null; status: string; http_status?: number | null; input_tokens?: number | null; output_tokens?: number | null; duration_ms?: number | null; error?: string | null; created_at: string }

const SUCCESS = new Set(["ITERATION_SUCCEEDED", "ITERATION_PARTIAL", "NO_WORK"]);
const TERMINAL = new Set(["ITERATION_SUCCEEDED", "ITERATION_PARTIAL", "ITERATION_FAILED", "ITERATION_BLOCKED", "RETRY_SCHEDULED", "BUDGET_EXHAUSTED", "CANCELLED", "NO_WORK"]);

const RESULT_NAMES: Record<string, string> = {
  ITERATION_SUCCEEDED: "Delivered",
  ITERATION_PARTIAL: "Partly delivered",
  ITERATION_FAILED: "Failed",
  ITERATION_BLOCKED: "Blocked: needs attention",
  RETRY_SCHEDULED: "Retry scheduled",
  BUDGET_EXHAUSTED: "Stopped: LLM budget used up",
  CANCELLED: "Cancelled",
  NO_WORK: "Nothing to do",
};

function parse(detail: string | null): unknown {
  if (detail == null || detail === "") return null;
  try { return JSON.parse(detail); } catch { return detail; }
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (v == null ? "" : typeof v === "string" ? v : JSON.stringify(v));
const human = (s: string) => s.toLowerCase().replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());

/** One log line for a transition: the state, plus its detail in words. */
function transitionLine(t: TransitionRow, d: unknown): string {
  const o = obj(d);
  const parts: string[] = [human(t.to_state)];
  if (typeof d === "string") parts.push(d);
  else if (Object.keys(o).length) {
    const bits = Object.entries(o)
      .filter(([k]) => k !== "results")
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.map(str).join(", ") : str(v)}`);
    if (bits.length) parts.push(bits.join(" · "));
  }
  return parts.join(" — ").slice(0, 1200);
}

/** Check results recorded with a test transition, as "✓ name" / "✗ name: detail". */
function checkLines(d: unknown): string[] {
  const results = obj(d).results;
  if (!Array.isArray(results)) return [];
  return results.map((r) => {
    const c = obj(r);
    return `${c.passed ? "✓" : "✗"} ${str(c.name)}${!c.passed && c.detail ? `: ${str(c.detail)}` : ""}`;
  });
}

export function buildPhases(input: {
  status: string;
  state: string | null;
  transitions: TransitionRow[];
  attempts: AttemptRow[];
  llm: LlmRow[];
  verification?: unknown;
  commitSha?: string | null;
  error?: string | null;
  now?: string;
}): Phase[] {
  const phases: Phase[] = [];
  let cur = null as Phase | null; // cast: assigned inside closures, so do not narrow to null
  let attempt = 0;

  const open = (key: string, name: string, agent: string, at: string, summary = ""): Phase => {
    if (cur && !cur.finishedAt) cur.finishedAt = at;
    cur = { key, name, agent, status: "done", startedAt: at, finishedAt: null, durationMs: null, summary, output: [], logs: [] };
    phases.push(cur);
    return cur;
  };
  const ensure = (key: string, name: string, agent: string, at: string): Phase => (cur && cur.key === key ? cur : open(key, name, agent, at));

  for (const t of input.transitions) {
    const d = parse(t.detail);
    const o = obj(d);
    const s = t.to_state;
    let p: Phase;
    switch (s) {
      case "QUEUED":
        p = open("start", "Start", "orchestrator", t.at, `Triggered by ${str(d) || "the scheduler"}`);
        break;
      case "FEATURE_SELECTED":
        p = ensure("start", "Start", "orchestrator", t.at);
        p.name = "Choose feature";
        p.summary = str(o.feature) || p.summary;
        if (o.feature) p.output.push(`Feature: ${str(o.feature)}`);
        if (o.reason) p.output.push(`Why: ${str(o.reason)}`);
        p.logs.push({ at: t.at, level: "info", text: transitionLine(t, d) });
        // Planning (an LLM request that can take minutes) starts right after the choice.
        open("plan", "Plan", "architect", t.at, "Planning the feature");
        continue;
      case "FEATURE_PLANNED": {
        p = ensure("plan", "Plan", "architect", t.at);
        const ms = Array.isArray(o.milestones) ? o.milestones.map(str) : [];
        p.summary = `${ms.length} milestone${ms.length === 1 ? "" : "s"} planned`;
        ms.forEach((m, i) => p.output.push(`${i + 1}. ${m}`));
        break;
      }
      case "MILESTONE_SELECTED":
        p = ensure("plan", "Plan", "orchestrator", t.at);
        if (p.summary === "Planning the feature") { p.summary = "Reused the saved plan"; p.agent = "orchestrator"; }
        p.output.push(`Working on milestone ${str(o.seq)}: ${str(o.milestone)}${Number(o.attemptsSoFar) ? ` (${str(o.attemptsSoFar)} earlier attempts)` : ""}`);
        break;
      case "IMPLEMENTATION_STARTED":
        attempt = Number(o.attempt) || attempt + 1;
        p = open(`implement-${attempt}`, `Implement · attempt ${attempt}`, "engineer", t.at, "Writing the code");
        break;
      case "IMPLEMENTATION_COMPLETED": {
        p = ensure(`implement-${attempt}`, `Implement · attempt ${attempt}`, "engineer", t.at);
        const files = Array.isArray(o.files) ? o.files.map(str) : [];
        p.summary = `${files.length} file${files.length === 1 ? "" : "s"} changed`;
        files.forEach((f) => p.output.push(f));
        break;
      }
      case "TESTING":
        p = open(`test-${attempt}`, `Test · attempt ${attempt}`, "quality", t.at, "Running build, tests and checks");
        break;
      case "VALIDATION_FAILED": {
        // Either the tests failed, or implementation itself failed before testing.
        p = cur?.key === `test-${attempt}` || cur?.key === `implement-${attempt}` ? cur : open(`test-${attempt}`, `Test · attempt ${attempt}`, "quality", t.at);
        p.status = "failed";
        const failed = Array.isArray(o.checks) ? o.checks.map(str) : [];
        p.summary = failed.length ? `Failed: ${failed.join(", ")}` : `Failed: ${str(o.code ?? d)}`;
        const lines = checkLines(d);
        if (lines.length) p.output.push(...lines);
        const a = input.attempts.find((x) => x.attempt === attempt);
        if (a?.error) p.output.push(a.error);
        break;
      }
      case "FAILURE_ANALYSIS":
      case "RETRY":
        p = cur ?? open("start", "Start", "orchestrator", t.at);
        if (s === "RETRY" && o.transient) p.output.push(`Temporary ${str(o.transient)} error; trying again in ${Math.round(Number(o.delayMs) / 1000)}s`);
        break;
      case "RECOVERY":
        p = open(`recovery-${t.at}`, o.mode === "reduce" ? "Recovery · reduce scope" : "Recovery · diagnose", "recovery", t.at,
          `Why: ${str(o.reason) || "repeated failure"}`);
        break;
      case "SCOPE_REDUCED": {
        p = cur ?? open(`recovery-${t.at}`, "Recovery · reduce scope", "recovery", t.at);
        p.summary = `Reduced to "${str(o.milestone)}"`;
        p.output.push(`Now delivering: ${str(o.milestone)}`);
        (Array.isArray(o.acceptance) ? o.acceptance.map(str) : []).forEach((a) => p.output.push(`  - ${a}`));
        if (o.remaining) p.output.push(`Kept for later as milestone ${str(o.remainingSeq)}: ${str(o.remaining)}`);
        break;
      }
      case "CORRECTION": {
        p = cur ?? open("start", "Start", "orchestrator", t.at);
        if (o.rootCause && !p.key.startsWith("recovery")) p.output.push(`Root cause: ${str(o.rootCause)}`);
        const strategy = str(o.strategy);
        const diag = /Recovery diagnosis: ([\s\S]*?)\nRequired approach: ([\s\S]*?)(?:\n|$)/.exec(strategy);
        if (diag && p.key.startsWith("recovery")) {
          p.summary = p.summary.startsWith("Reduced") ? p.summary : `Diagnosis: ${diag[1].slice(0, 160)}`;
          p.output.push(`Diagnosis: ${diag[1]}`, `New approach: ${diag[2]}`);
        } else if (strategy) p.output.push(`Next attempt will: ${strategy}`);
        break;
      }
      case "CODE_REVIEW":
        if (cur?.key === `test-${attempt}`) { cur.summary = "All checks passed"; cur.output.push(...checkLines(d)); }
        p = ensure("review", "Review & acceptance", "reviewer", t.at);
        if (p.output.length === 0) p.summary = "Reviewing the change against the acceptance criteria";
        break;
      case "ACCEPTANCE_CHECK": {
        p = ensure("review", "Review & acceptance", "reviewer", t.at);
        const crit = Array.isArray(o.criteria) ? o.criteria.map(obj) : [];
        const passed = crit.filter((c) => c.passed).length;
        p.summary = `${passed} of ${crit.length} acceptance criteria met`;
        crit.forEach((c) => p.output.push(`${c.passed ? "✓" : "✗"} ${str(c.criterion)}${c.evidence ? ` — ${str(c.evidence)}` : ""}`));
        break;
      }
      case "COMMIT":
        p = open("commit", "Commit & merge", "orchestrator", t.at, "Committing and merging into main");
        break;
      default:
        if (TERMINAL.has(s)) {
          if (cur && !cur.finishedAt) cur.finishedAt = t.at;
          const ok = SUCCESS.has(s);
          if (cur && !ok && cur.status !== "failed" && s !== "RETRY_SCHEDULED") cur.status = "failed";
          if (cur?.key === "commit" && ok) {
            cur.summary = o.sha ? `Merged ${str(o.sha).slice(0, 10)}${o.pushed === false ? " (push failed)" : " and pushed"}` : cur.summary;
          }
          p = open("result", RESULT_NAMES[s] ?? human(s), "orchestrator", t.at, typeof d === "string" ? d : str(input.error ?? "").slice(0, 300));
          p.status = ok ? "done" : s === "RETRY_SCHEDULED" ? "pending" : "failed";
          if (s === "ITERATION_BLOCKED" && typeof d === "string") { p.summary = d.split("\n")[0]; p.output.push(...d.split("\n").slice(1)); }
          p.finishedAt = t.at;
          if (o.featureCompleted) p.output.push("The whole feature is now complete");
          if (input.error && !ok) p.output.push(input.error);
        } else {
          p = cur ?? open("start", "Start", "orchestrator", t.at);
        }
    }
    p.logs.push({ at: t.at, level: s === "VALIDATION_FAILED" || (TERMINAL.has(s) && !SUCCESS.has(s)) ? "warn" : "info", text: transitionLine(t, d) });
  }

  // LLM requests land in the phase whose time window holds them.
  const now = input.now ?? new Date().toISOString();
  for (const c of input.llm) {
    const p = [...phases].reverse().find((x) => x.startedAt <= c.created_at) ?? phases[0];
    if (!p) continue;
    const tokens = (c.input_tokens ?? 0) + (c.output_tokens ?? 0);
    const bits = [`LLM ${c.agent}`, c.model ? `(${c.model})` : "", c.status, c.http_status ? `HTTP ${c.http_status}` : "", tokens ? `${tokens} tokens` : "", c.duration_ms ? `${Math.round(c.duration_ms / 1000)}s` : ""].filter(Boolean);
    p.logs.push({ at: c.created_at, level: c.status === "ok" ? "info" : "warn", text: bits.join(" · ") + (c.error ? ` — ${c.error.slice(0, 400)}` : "") });
  }

  const live = !TERMINAL.has(input.state ?? "") && !TERMINAL.has(input.status);
  phases.forEach((p, i) => {
    p.logs.sort((a, b) => a.at.localeCompare(b.at));
    if (!p.finishedAt && i < phases.length - 1) p.finishedAt = phases[i + 1].startedAt;
    if (i === phases.length - 1 && live) { p.status = "running"; p.finishedAt = null; }
    const end = p.finishedAt ?? (p.status === "running" ? now : null);
    p.durationMs = end ? Math.max(0, Date.parse(end) - Date.parse(p.startedAt)) : null;
    p.output = p.output.map((l) => l.slice(0, 4000));
  });
  return phases;
}

export interface RecoverySummary {
  implementAttempts: number;
  testFailures: number;
  recoveries: number;
  scopeReduced: boolean;
  latestFailure: string | null;
  latestDiagnosis: string | null;
  latestAction: string | null;
  llmCalls: number;
  tokens: number;
  durationMs: number | null;
}

/** Totals for the iteration card: how hard the team worked and where it stands. */
export function summarizeRecovery(phases: Phase[], llm: LlmRow[]): RecoverySummary {
  const tests = phases.filter((p) => p.key.startsWith("test-"));
  const last = <T>(xs: T[]) => (xs.length ? xs[xs.length - 1] : null);
  const failedTest = last(phases.filter((p) => p.status === "failed" && p.summary.startsWith("Failed") && (p.key.startsWith("test-") || p.key.startsWith("implement-"))));
  const recov = phases.filter((p) => p.key.startsWith("recovery"));
  const diag = last(recov.flatMap((p) => p.output.filter((o) => o.startsWith("Diagnosis: ")).map((o) => o.slice(11))));
  const action = last(phases.flatMap((p) => p.output.filter((o) => o.startsWith("Next attempt will: ") || o.startsWith("New approach: ")).map((o) => o.replace(/^(Next attempt will|New approach): /, ""))));
  const first = phases[0]?.startedAt;
  const end = last(phases)?.finishedAt ?? null;
  return {
    implementAttempts: phases.filter((p) => p.key.startsWith("implement-")).length,
    testFailures: tests.filter((p) => p.status === "failed").length,
    recoveries: recov.length,
    scopeReduced: recov.some((p) => p.summary.startsWith("Reduced")),
    latestFailure: failedTest ? failedTest.summary : null,
    latestDiagnosis: diag,
    latestAction: action ? action.split("\n")[0].slice(0, 300) : null,
    llmCalls: llm.filter((c) => c.status === "ok" || c.status === "error").length,
    tokens: llm.reduce((n, c) => n + (c.input_tokens ?? 0) + (c.output_tokens ?? 0), 0),
    durationMs: first ? Math.max(0, Date.parse(end ?? new Date().toISOString()) - Date.parse(first)) : null,
  };
}
