/**
 * The feature-delivery orchestrator: one scheduled iteration.
 *
 *   select feature → plan it once (milestones, persisted) → pick milestone →
 *   check budget → isolated worktree + baseline → implement → test → verify →
 *   (failure analysis → correction → retry)* → review → acceptance → commit →
 *   merge → post-merge regression check (rollback on failure) → record.
 *
 * Every state change is persisted (state.ts). An iteration only SUCCEEDS when
 * every verification check passes on the real diff; partial progress is kept
 * as a patch on the milestone and continued in the next iteration.
 */
import { execFileSync } from "child_process";
import { createHash } from "crypto";
import { existsSync, mkdirSync, rmSync, realpathSync } from "fs";
import { relative, resolve } from "path";
import { nanoid } from "nanoid";
import { sqlite } from "../db/index.js";
import { config } from "../core/config.js";
import { childLogger } from "../core/logger.js";
import { getOperatingMode } from "../core/modes.js";
import { runInIteration, remainingCalls, iterationUsage } from "../llm/budget.js";
import { planFeature } from "../agents/architect.js";
import { build } from "../agents/builder.js";
import { runChecks, reviewDelivery, type Checks } from "../agents/critic.js";
import {
  selectFeature, restructureBacklog, getFeature, getMilestones, saveMilestones, nextMilestone, nextAttempt, updateMilestone,
  completeMilestone, blockMilestone, updateFeatureScores, setFeatureStatus, parseJson, MAX_MILESTONE_ATTEMPTS,
  type FeatureRow, type MilestoneRow,
} from "./backlog.js";
import { createIteration, transition, currentState, unfinishedIterations, type DeliveryState } from "./state.js";
import { analyseDiff, verifyChange, addReview, gatesPassed, type VerificationReport } from "./verify.js";
import {
  classifyFailure, correctiveStrategy, rootCause, retryPolicy, backoffDelay, scheduleRetry, dueRetry, consumeRetry, cancelRetries,
  type ClassifiedFailure,
} from "./retry.js";
import { repoContext, TEST_CONVENTION } from "./context.js";

const log = childLogger("delivery");

// ---------- Dependencies (injectable for tests) ----------

export interface DeliveryGit {
  repoRoot(appDir: string): string;
  head(repoRoot: string): string;
  addWorktree(repoRoot: string, path: string, branch: string, base: string): void;
  removeWorktree(repoRoot: string, path: string): void;
  deleteBranch(repoRoot: string, branch: string): void;
  applyPatch(worktreeRoot: string, appRel: string, patch: string): boolean;
  commit(worktreeRoot: string, appRel: string, message: string): string;
  merge(repoRoot: string, branch: string, message: string): string;
  revertMerge(repoRoot: string, mergeSha: string): string;
}

const run = (cwd: string, args: string[], input?: string) =>
  execFileSync("git", args, { cwd, encoding: "utf-8", input, maxBuffer: 64 * 1024 * 1024, env: gitEnv() }).trim();

function gitEnv() {
  const env = { ...process.env };
  // Commits need an identity; use the bot's only when none is configured.
  env.GIT_AUTHOR_NAME ??= "Project Evolve";
  env.GIT_AUTHOR_EMAIL ??= "evolve-bot@project-evolve.app";
  env.GIT_COMMITTER_NAME ??= env.GIT_AUTHOR_NAME;
  env.GIT_COMMITTER_EMAIL ??= env.GIT_AUTHOR_EMAIL;
  return env;
}

export const realGit: DeliveryGit = {
  repoRoot: (appDir) => run(appDir, ["rev-parse", "--show-toplevel"]),
  head: (root) => run(root, ["rev-parse", "HEAD"]),
  addWorktree: (root, path, branch, base) => { run(root, ["worktree", "add", "-B", branch, path, base]); },
  removeWorktree: (root, path) => { try { run(root, ["worktree", "remove", "--force", path]); } catch { if (existsSync(path)) rmSync(path, { recursive: true, force: true }); try { run(root, ["worktree", "prune"]); } catch { /* ignore */ } } },
  deleteBranch: (root, branch) => { try { run(root, ["branch", "-D", branch]); } catch { /* already gone */ } },
  applyPatch: (wt, appRel, patch) => {
    try { run(wt, ["apply", "--3way", "--whitespace=nowarn", ...(appRel ? [`--directory=${appRel}`] : []), "-"], patch.endsWith("\n") ? patch : patch + "\n"); return true; } catch { return false; }
  },
  commit: (wt, appRel, message) => {
    run(wt, ["add", "-A", "--", appRel || "."]);
    run(wt, ["commit", "-m", message]);
    return run(wt, ["rev-parse", "HEAD"]);
  },
  merge: (root, branch, message) => { run(root, ["merge", "--no-ff", "-m", message, branch]); return run(root, ["rev-parse", "HEAD"]); },
  revertMerge: (root, sha) => { run(root, ["revert", "-m", "1", "--no-edit", sha]); return run(root, ["rev-parse", "HEAD"]); },
};

export interface DeliveryDeps {
  appDir: string;
  planFeature: typeof planFeature;
  implement: typeof build;
  runChecks: (dir: string) => Promise<Checks>;
  review: typeof reviewDelivery;
  pushFiles: (appDir: string, files: string[]) => Promise<{ success: boolean; error?: string }>;
  git: DeliveryGit;
  sleep: (ms: number) => Promise<void>;
  rand: () => number;
  now: () => number;
  /** Run the checks again on the merged main checkout and roll back on regression. */
  verifyAfterMerge: boolean;
  /** Restart the child app after a delivered milestone (otherwise it waits for an operator). */
  autoDeploy: boolean;
  /** Wall-clock budget for one iteration. */
  iterationMs: number;
}

export function defaultDeps(): DeliveryDeps {
  return {
    appDir: config.app.dir,
    planFeature,
    implement: build,
    runChecks,
    review: reviewDelivery,
    pushFiles: async (appDir, files) => {
      if (!process.env.GITHUB_TOKEN) return { success: false, error: "GITHUB_TOKEN not set (kept locally)" };
      const { pushEvolvedFiles } = await import("../db/persist.js");
      return pushEvolvedFiles(appDir, files);
    },
    git: realGit,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    rand: Math.random,
    now: Date.now,
    verifyAfterMerge: process.env.EVOLVE_VERIFY_AFTER_MERGE !== "false",
    autoDeploy: process.env.EVOLVE_AUTO_DEPLOY === "true",
    iterationMs: Number(process.env.EVOLVE_ITERATION_MINUTES || 90) * 60_000,
  };
}

// ---------- Result ----------

export interface DeliveryResult {
  iterationId: string;
  status: "SUCCEEDED" | "PARTIALLY_SUCCEEDED" | "FAILED" | "BUDGET_EXHAUSTED" | "CANCELLED" | "NO_WORK" | "RETRYING";
  featureId?: string;
  milestoneId?: string;
  commitSha?: string;
  error?: string;
  report?: VerificationReport;
}

class Ended extends Error {
  constructor(public result: DeliveryResult) { super(result.error ?? result.status); this.name = "Ended"; }
}

const running = new Map<string, AbortController>();
export function cancelDelivery(iterationId: string): boolean {
  const c = running.get(iterationId);
  if (!c) return false;
  c.abort();
  return true;
}

// ---------- Attempts (idempotent) ----------

export class DuplicateInvocation extends Error {
  constructor(msg: string) { super(msg); this.name = "DuplicateInvocation"; }
}

/** Record that an agent operation starts. A second start for the same milestone/attempt/operation is refused. */
export function startAttempt(iterationId: string, milestoneId: string, attempt: number, operation: string): string {
  const id = nanoid();
  const r = sqlite.prepare(
    "INSERT OR IGNORE INTO delivery_attempts (id, iteration_id, milestone_id, attempt, operation, status, started_at) VALUES (?, ?, ?, ?, ?, 'running', ?)",
  ).run(id, iterationId, milestoneId, attempt, operation, new Date().toISOString());
  if (r.changes !== 1) throw new DuplicateInvocation(`${operation} attempt ${attempt} for milestone ${milestoneId} already ran`);
  return id;
}

function finishAttempt(id: string, status: "succeeded" | "failed" | "retrying", f?: ClassifiedFailure | null, extra: { rootCause?: string; strategy?: string; changeHash?: string } = {}) {
  sqlite.prepare("UPDATE delivery_attempts SET status = ?, failure_class = ?, error = ?, root_cause = ?, strategy = ?, change_hash = ?, finished_at = ? WHERE id = ?")
    .run(status, f?.failureClass ?? null, f ? `${f.code}: ${f.message}`.slice(0, 2000) : null, extra.rootCause ?? null, extra.strategy ?? null, extra.changeHash ?? null, new Date().toISOString(), id);
}

function correctableFailures(milestoneId: string): number {
  // A reply with no usable changes (a free model answering with prose) says nothing about the
  // milestone, so it doesn't count towards blocking it.
  return (sqlite.prepare("SELECT count(*) AS n FROM delivery_attempts WHERE milestone_id = ? AND status = 'failed' AND failure_class = 'correctable' AND coalesce(error, '') NOT LIKE 'no_changes:%'").get(milestoneId) as { n: number }).n;
}

function attemptHistory(milestoneId: string): string[] {
  return (sqlite.prepare("SELECT attempt, error, strategy FROM delivery_attempts WHERE milestone_id = ? AND status = 'failed' ORDER BY attempt DESC LIMIT 4").all(milestoneId) as Array<{ attempt: number; error: string; strategy: string }>)
    .reverse().map((a) => `#${a.attempt}: ${String(a.error).slice(0, 220)}`);
}

function previousHashes(milestoneId: string): Set<string> {
  return new Set((sqlite.prepare("SELECT change_hash FROM delivery_attempts WHERE milestone_id = ? AND change_hash IS NOT NULL").all(milestoneId) as Array<{ change_hash: string }>).map((r) => r.change_hash));
}

/** Another live iteration already working on this milestone? (duplicate scheduler triggers, two workers) */
function milestoneBusy(iterationId: string, milestoneId: string): boolean {
  return !!sqlite.prepare(
    `SELECT 1 FROM delivery_iterations WHERE milestone_id = ? AND id != ? AND state NOT IN ('ITERATION_SUCCEEDED','ITERATION_PARTIAL','ITERATION_FAILED','RETRY_SCHEDULED','BUDGET_EXHAUSTED','CANCELLED','NO_WORK')`,
  ).get(milestoneId, iterationId);
}

// ---------- Compatibility with the existing history views ----------

function ensureProjectId(appDir: string): string {
  const row = sqlite.prepare("SELECT id FROM projects LIMIT 1").get() as { id: string } | undefined;
  if (row) return row.id;
  const id = nanoid();
  const now = new Date().toISOString();
  sqlite.prepare("INSERT INTO projects (id, name, description, app_dir, identity, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, "Evolving App", "An application that improves itself autonomously", appDir, "A modern web application that continuously evolves", now, now);
  return id;
}

function openCycleRow(iterationId: string, appDir: string) {
  try {
    const projectId = ensureProjectId(appDir);
    const n = ((sqlite.prepare("SELECT max(cycle_number) AS n FROM evolution_cycles WHERE project_id = ?").get(projectId) as { n: number | null }).n ?? 0) + 1;
    const now = new Date().toISOString();
    sqlite.prepare("INSERT INTO evolution_cycles (id, project_id, cycle_number, status, phase, started_at, created_at) VALUES (?, ?, ?, 'running', 'planning', ?, ?)")
      .run(iterationId, projectId, n, now, now);
  } catch (e) { log.warn({ error: (e as Error).message }, "Could not create the history row"); }
}

function closeCycleRow(iterationId: string, r: DeliveryResult, title: string | null, files: string[]) {
  const usage = iterationUsage(iterationId);
  const ok = r.status === "SUCCEEDED";
  try {
    sqlite.prepare(
      `UPDATE evolution_cycles SET status = ?, phase = ?, selected_improvement = coalesce(?, selected_improvement), commit_sha = ?, files_modified = ?,
         error_message = ?, lessons_learned = ?, tokens_consumed = ?, request_count = ?, estimated_cost = ?, completed_at = ? WHERE id = ?`,
    ).run(ok ? "completed" : r.status === "NO_WORK" ? "completed" : "failed", ok ? "completed" : "failed", title, r.commitSha ?? null, JSON.stringify(files),
      ok ? null : r.error ?? r.status, `${r.status}${r.error ? `: ${r.error}` : ""}`.slice(0, 2000), usage.tokens, usage.calls, usage.cost, new Date().toISOString(), iterationId);
    if (r.status === "NO_WORK") sqlite.prepare("DELETE FROM evolution_cycles WHERE id = ?").run(iterationId);
  } catch (e) { log.warn({ error: (e as Error).message }, "Could not update the history row"); }
}

// ---------- The iteration ----------

export async function runDelivery(trigger = "schedule", overrides: Partial<DeliveryDeps> = {}): Promise<DeliveryResult> {
  const deps = { ...defaultDeps(), ...overrides };
  const iterationId = nanoid();
  createIteration(iterationId, trigger);
  openCycleRow(iterationId, deps.appDir);
  const abort = new AbortController();
  running.set(iterationId, abort);
  const ctx: Ctx = { id: iterationId, deps, started: deps.now(), feature: null, milestone: null, files: [], worktree: null };
  let result: DeliveryResult;
  try {
    result = await runInIteration({ iterationId, signal: abort.signal }, () => iterate(ctx, abort.signal));
  } catch (e) {
    if (e instanceof Ended) result = e.result;
    else {
      const f = classifyFailure(e);
      log.error({ iterationId, error: f.message }, "Delivery iteration crashed");
      result = end(ctx, f.code === "cancelled" ? "CANCELLED" : "ITERATION_FAILED", f.message, f);
    }
  } finally {
    running.delete(iterationId);
    if (ctx.worktree) {
      // The branch is kept when the work was not merged, so it can be inspected; the patch is on the milestone.
      deps.git.removeWorktree(ctx.worktree.root, ctx.worktree.path);
    }
  }
  closeCycleRow(iterationId, result, ctx.feature ? `${ctx.feature.title}${ctx.milestone ? ` — ${ctx.milestone.title}` : ""}` : null, ctx.files);
  log.info({ iterationId, status: result.status, feature: ctx.feature?.title, milestone: ctx.milestone?.title, error: result.error }, "Delivery iteration finished");
  return result;
}

interface Ctx {
  id: string;
  deps: DeliveryDeps;
  started: number;
  feature: FeatureRow | null;
  milestone: MilestoneRow | null;
  files: string[];
  worktree: { root: string; path: string; branch: string; base: string; appRel: string; buildDir: string } | null;
}

const STATUS_FOR_END: Partial<Record<DeliveryState, DeliveryResult["status"]>> = {
  ITERATION_SUCCEEDED: "SUCCEEDED", ITERATION_PARTIAL: "PARTIALLY_SUCCEEDED", ITERATION_FAILED: "FAILED",
  BUDGET_EXHAUSTED: "BUDGET_EXHAUSTED", CANCELLED: "CANCELLED", NO_WORK: "NO_WORK", RETRY_SCHEDULED: "RETRYING",
};

function end(ctx: Ctx, state: DeliveryState, error?: string, f?: ClassifiedFailure | null, extra: Record<string, unknown> = {}): DeliveryResult {
  const cur = currentState(ctx.id);
  if (cur && STATUS_FOR_END[cur]) return { iterationId: ctx.id, status: STATUS_FOR_END[cur]! }; // already ended
  transition(ctx.id, state, error, { error: error?.slice(0, 2000) ?? null, failure_class: f?.failureClass ?? null, ...extra });
  return { iterationId: ctx.id, status: STATUS_FOR_END[state]!, featureId: ctx.feature?.id, milestoneId: ctx.milestone?.id, error };
}

function stop(ctx: Ctx, state: DeliveryState, error?: string, f?: ClassifiedFailure | null, extra: Record<string, unknown> = {}): never {
  throw new Ended(end(ctx, state, error, f, extra));
}

function deadline(ctx: Ctx) { return ctx.started + ctx.deps.iterationMs - 2 * 60_000; }

/**
 * A transient failure: back off (full jitter) and try again in this
 * iteration if there is time, otherwise schedule a durable retry.
 */
async function backoff(ctx: Ctx, f: ClassifiedFailure, transientCount: number, operation: string): Promise<void> {
  const policy = retryPolicy("transient");
  if (transientCount > policy.maxAttempts) stop(ctx, "ITERATION_FAILED", `Gave up after ${policy.maxAttempts} retries of ${operation}: ${f.message}`, f);
  const delay = backoffDelay(transientCount - 1, policy, ctx.deps.rand);
  const at = new Date(ctx.deps.now() + delay).toISOString();
  if (ctx.deps.now() + delay > deadline(ctx)) {
    scheduleRetry({ featureId: ctx.feature?.id, milestoneId: ctx.milestone?.id, operation, failureClass: "transient", attempt: transientCount, delayMs: delay, error: f.message }, ctx.deps.now());
    savePartial(ctx);
    stop(ctx, "RETRY_SCHEDULED", `${f.code}: retry scheduled for ${at}`, f, { next_retry_at: at });
  }
  transition(ctx.id, "RETRY", { transient: f.code, attempt: transientCount, delayMs: delay }, { next_retry_at: at, failure_class: "transient" });
  log.warn({ iterationId: ctx.id, code: f.code, delay }, `Transient ${operation} failure — backing off`);
  await ctx.deps.sleep(delay);
  sqlite.prepare("UPDATE delivery_iterations SET next_retry_at = NULL, recovered = recovered + 1 WHERE id = ?").run(ctx.id);
}

function handleStop(ctx: Ctx, f: ClassifiedFailure): never {
  if (f.code === "cancelled") stop(ctx, "CANCELLED", f.message, f);
  // Gateway down (breaker open) or quota used up: not repeated now, but resumed
  // durably once the gateway is expected back.
  if ((f.code === "breaker_open" || f.code === "quota") && f.resetAt && ctx.feature) {
    const delay = Math.max(60_000, Date.parse(f.resetAt) - ctx.deps.now());
    scheduleRetry({ featureId: ctx.feature.id, milestoneId: ctx.milestone?.id, operation: "resume", failureClass: "transient", attempt: 1, delayMs: delay, error: f.message }, ctx.deps.now());
    savePartial(ctx);
    stop(ctx, "RETRY_SCHEDULED", `${f.code}: resuming after ${f.resetAt}`, f, { next_retry_at: new Date(ctx.deps.now() + delay).toISOString() });
  }
  if (["budget", "quota", "breaker_open"].includes(f.code)) { savePartial(ctx); stop(ctx, "BUDGET_EXHAUSTED", f.message, f); }
  savePartial(ctx);
  stop(ctx, "ITERATION_FAILED", f.message, f);
}

/** Keep unmerged work as a patch on the milestone, so the next iteration continues from it. */
function savePartial(ctx: Ctx) {
  if (!ctx.worktree || !ctx.milestone) return;
  try {
    const d = analyseDiff(ctx.worktree.buildDir, ctx.worktree.base);
    if (d.files.length && d.patch.length < 400_000) {
      updateMilestone(ctx.milestone.id, { partial_patch: d.patch, progress_notes: `${d.sourceLines} source lines, ${d.testCasesAdded} test cases kept from iteration ${ctx.id}` });
    }
  } catch (e) { log.warn({ error: (e as Error).message }, "Could not save partial work"); }
}

async function iterate(ctx: Ctx, signal: AbortSignal): Promise<DeliveryResult> {
  const { deps } = ctx;
  const check = () => { if (signal.aborted) stop(ctx, "CANCELLED", "Cancelled by operator"); };

  // ---- 1. Select: a due retry first, else the active feature, else the best new one.
  let reason = "";
  const retry = dueRetry(deps.now());
  if (retry && consumeRetry(retry.id, deps.now()) && retry.feature_id) {
    const f = getFeature(retry.feature_id);
    if (f && f.status !== "completed" && f.status !== "blocked") {
      if (f.status !== "active") setFeatureStatus(f.id, "active");
      ctx.feature = getFeature(f.id);
      reason = `Resuming after ${retry.failure_class} failure (${retry.operation}, retry ${retry.attempt})`;
      sqlite.prepare("UPDATE delivery_iterations SET recovered = 1 WHERE id = ?").run(ctx.id);
    }
  }
  if (!ctx.feature) {
    let sel = selectFeature(getOperatingMode());
    if (!sel) { restructureBacklog(); sel = selectFeature(getOperatingMode()); }
    if (!sel) return end(ctx, "NO_WORK", getOperatingMode() === "paused" ? "Operating mode is paused" : "No substantial feature is eligible in this mode");
    ctx.feature = sel.feature;
    reason = sel.reason;
  }
  transition(ctx.id, "FEATURE_SELECTED", { feature: ctx.feature.title, reason }, { feature_id: ctx.feature.id });
  check();

  // ---- 2. Plan once per feature (persisted; never replanned).
  if (!getMilestones(ctx.feature.id).length) {
    if (remainingCalls(ctx.id).available < 3) stop(ctx, "BUDGET_EXHAUSTED", "Not enough LLM budget left to plan and implement a milestone; deferred");
    const repo = repoContext(deps.appDir);
    let transient = 0;
    for (;;) {
      try {
        const plan = await deps.planFeature(
          { title: ctx.feature.title, description: ctx.feature.description, acceptance: parseJson<string[]>(ctx.feature.acceptance, []) }, repo);
        updateFeatureScores(ctx.feature.id, plan.scores as never);
        if (plan.tooSmall || !plan.milestones.length) {
          sqlite.prepare("UPDATE features SET size = 'small', updated_at = ? WHERE id = ?").run(new Date().toISOString(), ctx.feature.id);
          setFeatureStatus(ctx.feature.id, "deferred", "The planner judged it too small to be a feature on its own");
          return end(ctx, "NO_WORK", `"${ctx.feature.title}" is too small to be a feature; deferred (it can become a subtask)`);
        }
        saveMilestones(ctx.feature.id, plan.milestones);
        break;
      } catch (e) {
        const f = classifyFailure(e);
        if (f.failureClass === "transient") { await backoff(ctx, f, ++transient, "plan"); continue; }
        if (f.failureClass === "correctable" && transient === 0) { transient++; continue; } // one re-ask for an unusable plan
        handleStop(ctx, f);
      }
    }
    transition(ctx.id, "FEATURE_PLANNED", { milestones: getMilestones(ctx.feature.id).map((m) => m.title) });
    // A plan costs a slow LLM call; back it up now so a redeploy mid-run doesn't lose it.
    void import("../db/persist.js").then(({ scheduleBackup }) => scheduleBackup(5_000, "after planning a feature", { urgent: true })).catch(() => {});
  }
  ctx.feature = getFeature(ctx.feature.id)!;

  // ---- 3. Milestone.
  const m = nextMilestone(ctx.feature.id);
  if (!m) {
    setFeatureStatus(ctx.feature.id, "completed");
    return end(ctx, "NO_WORK", `"${ctx.feature.title}" has no milestones left; marked completed`);
  }
  if (milestoneBusy(ctx.id, m.id)) stop(ctx, "CANCELLED", "Another iteration is already working on this milestone");
  ctx.milestone = m;
  transition(ctx.id, "MILESTONE_SELECTED", { milestone: m.title, seq: m.seq, attemptsSoFar: m.attempts }, { milestone_id: m.id });
  cancelRetries(m.id);

  // Budget estimate: an implement call and a review call at the very least.
  const budget = remainingCalls(ctx.id);
  if (budget.available < 2) stop(ctx, "BUDGET_EXHAUSTED", `Not enough LLM budget to deliver a milestone (${budget.available} requests left; need at least 2). Deferred; nothing was started.`);

  // ---- 4. Isolated worktree + baseline.
  const root = realpathSync(deps.git.repoRoot(deps.appDir));
  // Real paths on both sides: a symlinked app dir (e.g. /var → /private/var) must not escape the worktree.
  const appRel = relative(root, realpathSync(deps.appDir));
  const base = deps.git.head(root);
  const wtDir = resolve(root, "worktrees");
  if (!existsSync(wtDir)) mkdirSync(wtDir, { recursive: true });
  const branch = `evolve/${ctx.feature.id.slice(0, 6)}-m${m.seq}-${ctx.id.slice(0, 6)}`;
  const wtPath = resolve(wtDir, `it-${ctx.id.slice(0, 10)}`);
  try { deps.git.addWorktree(root, wtPath, branch, base); }
  catch (e) { stop(ctx, "ITERATION_FAILED", `Could not create an isolated worktree, so nothing was changed: ${(e as Error).message}`, { failureClass: "non_retryable", code: "repository", message: (e as Error).message }); }
  ctx.worktree = { root, path: wtPath, branch, base, appRel, buildDir: resolve(wtPath, appRel) };

  let baseline: Checks | null = null;
  try { baseline = await deps.runChecks(ctx.worktree.buildDir); } catch (e) { log.warn({ error: (e as Error).message }, "Baseline checks could not run"); }
  if (m.partial_patch) {
    const ok = deps.git.applyPatch(wtPath, appRel, m.partial_patch);
    log.info({ milestone: m.title, applied: ok }, "Continuing from the milestone's saved partial work");
  }
  check();

  // ---- 5. Implement → test → verify, with corrections.
  const acceptance = parseJson<string[]>(m.acceptance, []);
  const testPlan = parseJson<string[]>(m.test_plan, []);
  const files = parseJson<{ create: string[]; modify: string[] }>(m.files, { create: [], modify: [] });
  const subtasks = parseJson<string[]>(m.subtasks, []);
  const plan = {
    title: `${ctx.feature.title}: ${m.title}`,
    approach: m.description ?? "",
    steps: (subtasks.length ? subtasks : [m.description ?? m.title]).map((d, i) => ({ step: i + 1, description: d, files: [...files.create, ...files.modify] })),
    filesToCreate: files.create, filesToModify: files.modify, filesToDelete: [],
    acceptanceCriteria: acceptance, testPlan, testConvention: TEST_CONVENTION, requireTests: true,
  };
  const goalTexts = [ctx.feature.title, m.title, m.description ?? "", ...acceptance];
  const maxCorrections = retryPolicy("correctable").maxAttempts;
  let corrections = 0;
  let transient = 0;
  const touched = new Set<string>(); // files earlier attempts in this run changed
  let feedback: Parameters<typeof build>[2] = m.last_error
    ? { rejectionReason: "The previous iteration did not finish this milestone", feedback: m.last_error, attempt: m.attempts, history: attemptHistory(m.id) }
    : undefined;

  for (;;) {
    check();
    if (correctableFailures(m.id) >= MAX_MILESTONE_ATTEMPTS) {
      blockMilestone(m.id, `Failed ${MAX_MILESTONE_ATTEMPTS} attempts: ${m.last_error ?? ""}`);
      stop(ctx, "ITERATION_FAILED", `Milestone blocked after ${MAX_MILESTONE_ATTEMPTS} failed attempts`);
    }
    if (remainingCalls(ctx.id).available < 1) {
      savePartial(ctx);
      stop(ctx, "BUDGET_EXHAUSTED", "LLM budget exhausted before the milestone could be validated; partial work saved, not reported as delivered");
    }
    const attempt = nextAttempt(m.id);
    const attemptId = startAttempt(ctx.id, m.id, attempt, "implement");
    sqlite.prepare("UPDATE delivery_iterations SET attempt = ? WHERE id = ?").run(attempt, ctx.id);
    transition(ctx.id, "IMPLEMENTATION_STARTED", { attempt });

    let built: Awaited<ReturnType<typeof build>>;
    try {
      built = await deps.implement(ctx.worktree.buildDir, withContextFiles(plan, ctx.worktree.buildDir, touched, feedback?.feedback), feedback);
    } catch (e) {
      const f = classifyFailure(e);
      finishAttempt(attemptId, f.failureClass === "transient" ? "retrying" : "failed", f);
      if (f.failureClass === "transient") { await backoff(ctx, f, ++transient, "implement"); continue; }
      handleStop(ctx, f);
    }

    let failure: ClassifiedFailure | null = null;
    let report: VerificationReport | null = null;
    let patch = "";
    for (const f of built.filesChanged) touched.add(f);
    if (!built.filesChanged.length) {
      failure = { failureClass: "correctable", code: "no_changes", message: built.log || "The engineer produced no file changes" };
      transition(ctx.id, "VALIDATION_FAILED", failure.code);
    } else {
      transition(ctx.id, "IMPLEMENTATION_COMPLETED", { files: built.filesChanged });
      transition(ctx.id, "TESTING");
      const checks = await deps.runChecks(ctx.worktree.buildDir);
      const diff = analyseDiff(ctx.worktree.buildDir, base);
      patch = diff.patch;
      ctx.files = diff.files.map((f) => f.path);
      report = verifyChange({ diff, checks, baseline, plannedFiles: [...files.create, ...files.modify], goalTexts });
      failure = report.failure;
      if (!failure) {
        transition(ctx.id, "CODE_REVIEW", { results: checkResults(report.checks) });
        let review: Awaited<ReturnType<typeof reviewDelivery>> | null = null;
        let reviewTransient = 0;
        while (!review) {
          try {
            review = await deps.review({ feature: ctx.feature, milestone: { title: m.title, description: m.description ?? "" }, acceptance, patch, gates: report.checks.map((c) => `${c.name}: ${c.detail.split("\n")[0]}`) });
          } catch (e) {
            const f = classifyFailure(e);
            if (f.failureClass !== "transient") { finishAttempt(attemptId, "failed", f); handleStop(ctx, f); }
            await backoff(ctx, f, ++reviewTransient, "review");
            transition(ctx.id, "CODE_REVIEW", { retry: reviewTransient });
          }
        }
        report = addReview(report, review, acceptance);
        const reviewed = report.checks.find((c) => c.id === "reviewed")!.passed;
        if (reviewed) transition(ctx.id, "ACCEPTANCE_CHECK", { criteria: report.criteria });
        failure = report.failure;
      }
      if (failure) transition(ctx.id, "VALIDATION_FAILED", { code: failure.code, checks: report.checks.filter((c) => !c.passed).map((c) => c.name), results: checkResults(report.checks) });
    }

    if (!failure && report) {
      finishAttempt(attemptId, "succeeded", null, { changeHash: hash(patch) });
      return await commitAndRecord(ctx, m, report, patch, built.filesChanged);
    }

    // ---- Failure analysis → correction → retry.
    const f = failure!;
    transition(ctx.id, "FAILURE_ANALYSIS", { code: f.code });
    const cause = rootCause(f.message);
    const changeHash = patch ? hash(patch) : undefined;
    const repeated = changeHash ? previousHashes(m.id).has(changeHash) : false;
    const strategy = correctiveStrategy(f) + (repeated ? " Your last attempt produced exactly the same change as an earlier failed one: take a genuinely different approach." : "");
    finishAttempt(attemptId, "failed", f, { rootCause: cause, strategy, changeHash });
    updateMilestone(m.id, { last_error: `${f.code}: ${cause}`.slice(0, 2000) });
    corrections++;

    const enoughBudget = remainingCalls(ctx.id).available >= 2;
    if (corrections >= maxCorrections || !enoughBudget) {
      savePartial(ctx);
      const partial = report && gatesPassed(report);
      if (partial && report) {
        const passed = report.criteria.filter((c) => c.passed).length;
        updateMilestone(m.id, { status: "partial", progress_notes: `Working, tested code; ${passed}/${report.criteria.length} acceptance criteria met. Remaining: ${report.criteria.filter((c) => !c.passed).map((c) => c.criterion).join("; ")}`.slice(0, 2000) });
        persistReport(ctx, report, patch);
        stop(ctx, "ITERATION_PARTIAL", `Milestone not complete: ${f.code}. Progress kept for the next iteration.`, f);
      }
      if (report) persistReport(ctx, report, patch);
      stop(ctx, enoughBudget ? "ITERATION_FAILED" : "BUDGET_EXHAUSTED",
        enoughBudget ? `No passing implementation after ${corrections} correction(s): ${f.code}: ${cause.split("\n")[0]}` : "LLM budget exhausted before the milestone could be validated; partial work saved", f);
    }
    transition(ctx.id, "CORRECTION", { strategy, rootCause: cause });
    feedback = { rejectionReason: `${f.code}: ${cause.split("\n")[0]}`.slice(0, 300), feedback: cause, attempt, strategy, history: attemptHistory(m.id) };
    transition(ctx.id, "RETRY", { correction: corrections });
  }
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

function persistReport(ctx: Ctx, report: VerificationReport, patch: string) {
  sqlite.prepare(
    "UPDATE delivery_iterations SET verification = ?, diff = ?, tests_added = ?, tests_passed = ?, criteria_total = ?, criteria_passed = ?, regression = ? WHERE id = ?",
  ).run(JSON.stringify(report), patch.slice(0, 200_000), report.diff.testCasesAdded, report.testsPassed ?? 0, report.criteria.length,
    report.criteria.filter((c) => c.passed).length, report.regression ? 1 : 0, ctx.id);
}

async function commitAndRecord(ctx: Ctx, m: MilestoneRow, report: VerificationReport, patch: string, changed: string[]): Promise<DeliveryResult> {
  const { deps } = ctx;
  const wt = ctx.worktree!;
  const feature = ctx.feature!;
  transition(ctx.id, "COMMIT");

  // Duplicate-commit guard: a milestone is committed once.
  const fresh = (sqlite.prepare("SELECT status, commit_sha FROM milestones WHERE id = ?").get(m.id) as { status: string; commit_sha: string | null });
  if (fresh.status === "done") stop(ctx, "CANCELLED", `Milestone already delivered in ${fresh.commit_sha}`);

  const message = `feat(${slug(feature.title)}): ${m.title}\n\nFeature: ${feature.title} (milestone ${m.seq})\nAcceptance: ${report.criteria.filter((c) => c.passed).length}/${report.criteria.length} criteria met\nTests added: ${report.diff.testCasesAdded}\n\n[auto-evolved] [skip render]`;
  let sha: string;
  let mergeSha: string;
  try {
    sha = deps.git.commit(wt.path, wt.appRel, message);
    mergeSha = deps.git.merge(wt.root, wt.branch, `Merge ${wt.branch}: ${feature.title} — ${m.title}`);
  } catch (e) {
    const f: ClassifiedFailure = { failureClass: "non_retryable", code: "commit_failed", message: (e as Error).message };
    report.checks.push({ id: "committed", name: "Changes committed", passed: false, detail: f.message.slice(0, 500) });
    savePartial(ctx);
    persistReport(ctx, report, patch);
    updateMilestone(m.id, { last_error: `commit_failed: ${f.message}`.slice(0, 2000) });
    stop(ctx, "ITERATION_FAILED", `Commit failed; the work is kept on branch ${wt.branch} and as a patch on the milestone: ${f.message.slice(0, 300)}`, f);
  }

  // Post-merge regression check on the real checkout: roll back if anything broke.
  if (deps.verifyAfterMerge) {
    const after = await deps.runChecks(deps.appDir).catch(() => null);
    const broke = after && (!after.testCheck.passed || !after.buildCheck.passed || !after.typescriptCheck.passed);
    if (broke) {
      let rolledBack = false;
      try { deps.git.revertMerge(wt.root, mergeSha!); rolledBack = true; } catch (e) { log.error({ error: (e as Error).message }, "Rollback failed"); }
      report.checks.push({ id: "no_regression_after_merge", name: "No regression after merge", passed: false, detail: rolledBack ? "Regression found on main; the merge was reverted" : "Regression found on main and the revert FAILED — operator attention needed" });
      report.regression = true;
      persistReport(ctx, report, patch);
      updateMilestone(m.id, { partial_patch: patch.slice(0, 400_000), last_error: "regression: checks failed after merging; merge reverted" });
      stop(ctx, "ITERATION_FAILED", rolledBack ? "Regression after merge; rolled back" : "Regression after merge; rollback failed", { failureClass: "correctable", code: "regression", message: "post-merge checks failed" });
    }
  }

  report.checks.push({ id: "committed", name: "Changes committed", passed: true, detail: `${sha!.slice(0, 10)} merged as ${mergeSha!.slice(0, 10)}` });
  persistReport(ctx, report, patch);
  const persisted = !!sqlite.prepare("SELECT 1 FROM delivery_iterations WHERE id = ? AND verification IS NOT NULL").get(ctx.id);
  report.checks.push({ id: "persisted", name: "Execution results persisted", passed: persisted, detail: persisted ? "Verification, diff and transitions stored" : "Could not store the record" });
  persistReport(ctx, report, patch);
  deps.git.removeWorktree(wt.root, wt.path);
  ctx.worktree = null;
  deps.git.deleteBranch(wt.root, wt.branch);

  const { featureCompleted } = completeMilestone(m.id, ctx.id, sha!);
  if (featureCompleted) {
    sqlite.prepare("UPDATE ideas SET status = 'shipped', updated_at = ? WHERE feature_id = ? AND status IN ('queued', 'failed', 'blocked', 'proposed', 'ready')")
      .run(new Date().toISOString(), feature.id);
  }

  // Persist the change outside this (ephemeral) machine, then gate the deploy.
  // Push every file the milestone's diff touches: a correction attempt only reports the files
  // it changed itself, but earlier attempts' files are part of the same merged change.
  const toPush = [...new Set([...changed, ...filesInPatch(patch)])];
  const push = await deps.pushFiles(deps.appDir, toPush).catch((e) => ({ success: false, error: (e as Error).message }));
  sqlite.prepare("INSERT INTO system_config (key, value, updated_at) VALUES ('delivery_deploy_pending', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .run(JSON.stringify({ sha: sha!, iterationId: ctx.id, at: new Date().toISOString(), pushed: push.success }), new Date().toISOString());
  if (deps.autoDeploy) {
    try { const { deployApp } = await import("../deploy/deployer.js"); await deployApp(ctx.id, deps.appDir); } catch (e) { log.warn({ error: (e as Error).message }, "Auto-deploy failed"); }
  }

  transition(ctx.id, "ITERATION_SUCCEEDED", { sha: sha!, featureCompleted, pushed: push.success }, { commit_sha: sha! });
  return { iterationId: ctx.id, status: "SUCCEEDED", featureId: feature.id, milestoneId: m.id, commitSha: sha!, report };
}

/**
 * A correction must see the code it is fixing: besides the planned files, show
 * the engineer every file the error output names and every file an earlier
 * attempt changed (they persist in the worktree). Only existing app files.
 */
export function withContextFiles<P extends { filesToModify?: string[]; filesToCreate?: string[] }>(
  plan: P, appDir: string, touched: Iterable<string>, errorText?: string,
): P {
  const known = new Set([...(plan.filesToModify ?? []), ...(plan.filesToCreate ?? [])]);
  const extra: string[] = [];
  const add = (f: string) => {
    const rel = f.replace(/^\.\//, "");
    if (known.has(rel) || extra.includes(rel) || rel.includes("..") || rel.startsWith("node_modules/")) return;
    if (existsSync(resolve(appDir, rel))) extra.push(rel);
  };
  for (const f of touched) add(f);
  for (const m of (errorText ?? "").matchAll(/(?:^|[\s'"(/])((?:src|test|tests|public|lib)\/[\w./-]+\.(?:ts|tsx|mts|js|mjs|cjs|json|html|css))/gm)) add(m[1]);
  if (!extra.length) return plan;
  return { ...plan, filesToModify: [...(plan.filesToModify ?? []), ...extra.slice(0, 12)] };
}

/** App-relative paths a unified diff touches (new side), e.g. from "diff --git a/x b/x". */
export function filesInPatch(patch: string): string[] {
  const out = new Set<string>();
  for (const m of patch.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)) out.add(m[2]);
  return [...out];
}

const slug = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30).replace(/-[a-z0-9]*$/, (m) => (m.length < 5 ? "" : m)).replace(/-$/, "") || "feature";

// ---------- Recovery ----------

/**
 * On boot (when no live process holds the iteration lock): iterations a dead
 * process left mid-flight are closed as CANCELLED, their milestone keeps its
 * attempts and history, and a retry due now makes the next tick resume the
 * same feature before anything new is selected.
 */
export function recoverDelivery(nowMs = Date.now()): number {
  const open = unfinishedIterations();
  for (const it of open) {
    try {
      transition(it.id, "CANCELLED", "Interrupted by a restart; will resume", { error: "Interrupted by a process restart" });
    } catch { sqlite.prepare("UPDATE delivery_iterations SET state = 'CANCELLED', status = 'CANCELLED', finished_at = ? WHERE id = ?").run(new Date(nowMs).toISOString(), it.id); }
    sqlite.prepare("UPDATE delivery_attempts SET status = 'failed', failure_class = 'transient', error = 'interrupted by restart', finished_at = ? WHERE iteration_id = ? AND status = 'running'")
      .run(new Date(nowMs).toISOString(), it.id);
    if (it.feature_id) {
      scheduleRetry({ featureId: it.feature_id, milestoneId: it.milestone_id, operation: "resume", failureClass: "transient", attempt: it.attempt, delayMs: 0, error: "Interrupted by a restart" }, nowMs);
    }
  }
  return open.length;
}

/** Every check's outcome, short enough to keep in a transition (shown per phase on the homepage). */
export function checkResults(checks: Array<{ name: string; passed: boolean; detail: string }>) {
  return checks.map((c) => ({ name: c.name, passed: c.passed, detail: c.passed ? c.detail.split("\n")[0].slice(0, 100) : c.detail.slice(0, 260) }));
}
