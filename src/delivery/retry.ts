/**
 * Retry and recovery: classify a failure, decide how (or whether) to retry,
 * and persist retries so they survive restarts.
 *
 * - transient       → back off with full jitter, then repeat the operation
 *                     (gateway 5xx/429/network, SQLite busy, npm registry).
 * - correctable     → never just repeat: the engineering agent gets the exact
 *                     error and must make a corrective change first
 *                     (compile/test/build failure, incomplete or rejected work).
 * - non_retryable   → stop (credentials, missing secrets, config, budget,
 *                     cancelled, broken repository).
 */
import { nanoid } from "nanoid";
import { sqlite } from "../db/index.js";
import { LLMCallError } from "../llm/budget.js";

export type FailureClass = "transient" | "correctable" | "non_retryable";

export interface ClassifiedFailure {
  failureClass: FailureClass;
  /** Short machine code: rate_limited, gateway_5xx, network, db_busy, compile, tests, build, no_changes, review_rejected, acceptance, budget, … */
  code: string;
  message: string;
  /** When the gateway said it will be usable again (quota reset, breaker cooldown). */
  resetAt?: string | null;
}

export interface RetryPolicy {
  initialDelayMs: number;
  multiplier: number;
  maxDelayMs: number;
  maxAttempts: number;
}

const envNum = (k: string, d: number) => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) && v > 0 ? v : d;
};

/** Defaults from the brief; each overridable by env. */
export function retryPolicy(cls: FailureClass): RetryPolicy {
  if (cls === "non_retryable") return { initialDelayMs: 0, multiplier: 1, maxDelayMs: 0, maxAttempts: 0 };
  const maxAttempts = envNum("EVOLVE_RETRY_MAX_ATTEMPTS", 4);
  // Corrections are cheap relative to the run's budget (one implement call each, with the
  // exact error), so a milestone gets more of them than transient network retries.
  if (cls === "correctable") return { initialDelayMs: 0, multiplier: 1, maxDelayMs: 0, maxAttempts: envNum("EVOLVE_MAX_CORRECTIONS", 8) };
  return {
    initialDelayMs: envNum("EVOLVE_RETRY_INITIAL_SECONDS", 30) * 1000,
    multiplier: envNum("EVOLVE_RETRY_MULTIPLIER", 2),
    maxDelayMs: envNum("EVOLVE_RETRY_MAX_SECONDS", 15 * 60) * 1000,
    maxAttempts,
  };
}

/** Full jitter: delay = random(0, min(maxDelay, initialDelay × multiplier^attempt)). attempt is 0-based. */
export function backoffDelay(attempt: number, policy: RetryPolicy, rand: () => number = Math.random): number {
  const cap = Math.min(policy.maxDelayMs, policy.initialDelayMs * Math.pow(policy.multiplier, Math.max(0, attempt)));
  return Math.floor(rand() * cap);
}

const TRANSIENT_TEXT = /\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|network error|SQLITE_BUSY|database is locked|ERR_SOCKET)\b|(status|HTTP)\s*(502|503|504)\b/i;
const NPM_TRANSIENT = /npm ERR! (code (ECONNRESET|ETIMEDOUT|EAI_AGAIN|E5\d\d)|network)/i;
const NON_RETRYABLE_TEXT = /(status|HTTP)\s*(401|403)\b|\b(unauthori[sz]ed|forbidden|invalid (api )?key|missing (secret|token)|invalid configuration|not a git repository|fatal: bad object|corrupt(ed)? (repository|index|database))\b/i;

/** Classify any failure the delivery engine can see. */
export function classifyFailure(err: unknown): ClassifiedFailure {
  if (err && typeof err === "object" && "failureClass" in err && "code" in err) return err as ClassifiedFailure;
  const message = err instanceof Error ? err.message : String(err ?? "unknown error");

  if (err instanceof LLMCallError) {
    if (err.kind === "budget") return { failureClass: "non_retryable", code: "budget", message };
    if (err.kind === "quota") return { failureClass: "non_retryable", code: "quota", message, resetAt: err.resetAt };
    if (err.kind === "breaker") return { failureClass: "non_retryable", code: "breaker_open", message, resetAt: err.resetAt };
    if (err.kind === "invalid_response") return { failureClass: "transient", code: "invalid_response", message };
    if (/cancel/i.test(message)) return { failureClass: "non_retryable", code: "cancelled", message };
    if (err.httpStatus === 429) return { failureClass: "transient", code: "rate_limited", message };
    if (err.httpStatus === 401 || err.httpStatus === 403) return { failureClass: "non_retryable", code: "credentials", message };
    if (err.httpStatus !== null && err.httpStatus >= 400 && err.httpStatus < 500) return { failureClass: "non_retryable", code: `gateway_${err.httpStatus}`, message };
    if (err.httpStatus !== null && err.httpStatus >= 500) return { failureClass: "transient", code: "gateway_5xx", message };
    return { failureClass: "transient", code: "network", message };
  }
  if (err instanceof Error && err.name === "DeliveryCancelled") return { failureClass: "non_retryable", code: "cancelled", message };
  if (/No LLM provider configured|LLM_GATEWAY_TOKEN|GITHUB_TOKEN not set/i.test(message)) return { failureClass: "non_retryable", code: "missing_secret", message };
  if (NON_RETRYABLE_TEXT.test(message)) return { failureClass: "non_retryable", code: "config", message };
  if (NPM_TRANSIENT.test(message) || TRANSIENT_TEXT.test(message)) return { failureClass: "transient", code: /SQLITE|locked/i.test(message) ? "db_busy" : "network", message };
  return { failureClass: "correctable", code: "implementation", message };
}

/** Make a correctable failure from verification output. */
export function correctable(code: string, message: string): ClassifiedFailure {
  return { failureClass: "correctable", code, message };
}

/**
 * The few lines that explain a failure: compiler errors, failing assertions,
 * missing modules. Deterministic, so no LLM call is spent on diagnosis.
 */
export function rootCause(output: string, max = 12): string {
  const lines = output.split("\n").map((l) => l.trimEnd()).filter(Boolean);
  // node --test (TAP): keep each failing test with its diagnostic block, so the
  // engineer sees actual vs expected and where it failed, not just "expected: 200".
  const blocks: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*not ok \d+/.test(lines[i])) continue;
    const block = [lines[i].trim()];
    for (let j = i + 1; j < lines.length && block.length < 16; j++) {
      const l = lines[j];
      if (/^\s*(not )?ok \d+|^\s*\.\.\.$|^#/.test(l)) break;
      if (/^\s*(---|duration_ms:|type: 'test')/.test(l) || /node:internal|node_modules/.test(l)) continue;
      block.push(l);
    }
    // node prints a test's stderr as "# ..." lines just before its
    // "# Subtest:" line. That holds the real error when a whole file crashed
    // (e.g. the server threw on import: only "test failed" otherwise) or when
    // the app logged an error and answered 500. Put it in front.
    {
      const crashed = block.some((l) => /exitCode: [1-9]|error: 'test failed'/.test(l));
      const crash: string[] = [];
      let k = i - 1;
      if (k >= 0 && /^# Subtest:/.test(lines[k])) k--;
      for (; k >= 0 && /^#/.test(lines[k]) && !/^# Subtest:|^# (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) /.test(lines[k]); k--) crash.unshift(lines[k].replace(/^# ?/, ""));
      const from = crash.findIndex((l) => /Error|error TS|Cannot find/.test(l));
      const useful = (from >= 0 ? crash.slice(from) : crash).filter((l) => !/node:internal|\(node:|node_modules|^Node\.js v/.test(l)).slice(0, 12);
      if (useful.length && (crashed || from >= 0)) block.splice(1, 0, crashed ? "  crashed while loading:" : "  errors the app logged during this test:", ...useful.map((l) => `    ${l}`));
    }
    blocks.push(block.join("\n"));
  }
  if (blocks.length) return blocks.join("\n").slice(0, 3000);
  const hits = lines.filter((l) => /error TS\d+|SyntaxError|ReferenceError|TypeError|AssertionError|Cannot find module|not ok \d+|✖|FAIL|Error:|expected|failed/i.test(l));
  return (hits.length ? hits : lines.slice(-max)).slice(0, max).join("\n").slice(0, 2000);
}

/** What the engineering agent should do differently, from the failure code. */
export function correctiveStrategy(f: ClassifiedFailure): string {
  switch (f.code) {
    case "compile": return "Fix the type and syntax errors listed. Change only what the errors point at; do not rewrite unrelated code.";
    case "build": return "Make the build pass: fix the failing build step shown in the output.";
    case "runtime": return "The built app does not work when it runs: a page errors or is missing. Read the server output shown with the failure (it has the real error, e.g. a file read relative to dist/ that tsc never copied), fix that cause, and make every listed path answer. If a script or stylesheet does not load, find what intercepts it (a route like /tools/:tool/ also matches /tools/x.js in Express 5: call next() for anything that isn't a page) and fix that. If a script looks up an element id the page lacks, make the HTML and the script agree. If a new page is unlinked, add it to the shared navigation in the layout.";
    case "tests": return "Make the failing tests pass by fixing the implementation (not by weakening or deleting assertions). Keep the new tests.";
    case "regression": return "An existing check that passed before now fails. Restore the broken behaviour while keeping the new feature. Tests named as no longer passing must pass again: if you deleted, renamed or replaced an existing test, put it back unchanged (it is the app's existing behaviour) and add new tests alongside it.";
    case "no_changes": return "The previous attempt produced no usable file changes. Produce concrete file changes for every planned file.";
    case "not_substantive": return "The previous attempt changed only documentation, config, styles or formatting. Implement the actual behaviour in source code.";
    case "missing_tests": return "Add test files that exercise the new behaviour (they must run under the app's test script) and make them pass.";
    case "irrelevant": return "The changes did not touch the planned area. Implement the milestone in the planned files.";
    case "review_rejected": return "Address every issue the reviewer raised; cite how each one is fixed.";
    case "user_acceptance": return "QA tested the running app as a user and found blockers. Fix each one at the cause, using the evidence and the suggested fix, and add a test that would have caught it (e.g. request the page's script and assert 200).";
    case "acceptance": return "Complete every acceptance criterion still failing; do not stop at a partial implementation.";
    case "absolute_urls": return "The app runs under /app/ with <base href=\"/app/\">: replace every absolute URL listed (\"/api/x\", \"/todos\") with a relative one (\"api/x\", \"todos/\"). Never write a <base> tag: the server inserts it.";
    case "missing_dependency": return "Do not use packages that are not installed: implement with the app's existing dependencies or Node built-ins.";
    default: return "Read the error, find its cause, and change the approach: do not repeat the previous attempt.";
  }
}

// ---------- Durable retry schedule ----------

export interface RetryRow {
  id: string; feature_id: string | null; milestone_id: string | null; operation: string; failure_class: FailureClass;
  attempt: number; due_at: string; status: "pending" | "consumed" | "cancelled"; error: string | null; created_at: string; consumed_at: string | null;
}

export function scheduleRetry(r: { featureId?: string | null; milestoneId?: string | null; operation: string; failureClass: FailureClass; attempt: number; delayMs: number; error: string }, nowMs = Date.now()): RetryRow {
  // One pending retry per milestone: a newer one replaces it (no duplicate runs).
  if (r.milestoneId) sqlite.prepare("UPDATE retry_schedule SET status = 'cancelled', consumed_at = ? WHERE milestone_id = ? AND status = 'pending'").run(new Date(nowMs).toISOString(), r.milestoneId);
  const id = nanoid();
  sqlite.prepare(
    "INSERT INTO retry_schedule (id, feature_id, milestone_id, operation, failure_class, attempt, due_at, status, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
  ).run(id, r.featureId ?? null, r.milestoneId ?? null, r.operation, r.failureClass, r.attempt, new Date(nowMs + r.delayMs).toISOString(), r.error.slice(0, 1000), new Date(nowMs).toISOString());
  return sqlite.prepare("SELECT * FROM retry_schedule WHERE id = ?").get(id) as RetryRow;
}

export function dueRetry(nowMs = Date.now()): RetryRow | null {
  return (sqlite.prepare("SELECT * FROM retry_schedule WHERE status = 'pending' AND due_at <= ? ORDER BY due_at LIMIT 1").get(new Date(nowMs).toISOString()) as RetryRow | undefined) ?? null;
}

export function nextRetry(): RetryRow | null {
  return (sqlite.prepare("SELECT * FROM retry_schedule WHERE status = 'pending' ORDER BY due_at LIMIT 1").get() as RetryRow | undefined) ?? null;
}

/** Claim a due retry exactly once (two ticks can't both run it). */
export function consumeRetry(id: string, nowMs = Date.now()): boolean {
  return sqlite.prepare("UPDATE retry_schedule SET status = 'consumed', consumed_at = ? WHERE id = ? AND status = 'pending'").run(new Date(nowMs).toISOString(), id).changes === 1;
}

export function cancelRetries(milestoneId: string) {
  sqlite.prepare("UPDATE retry_schedule SET status = 'cancelled', consumed_at = ? WHERE milestone_id = ? AND status = 'pending'").run(new Date().toISOString(), milestoneId);
}
