import { db, schema } from "../db/index.js";
import { and, eq, desc, sql } from "drizzle-orm";
import { observe } from "../agents/observer.js";
import { strategize } from "../agents/strategist.js";
import { plan, planFromContract, type ImplementationPlan } from "../agents/architect.js";
import { build } from "../agents/builder.js";
import { evaluate, runChecks, type Checks, type EvaluationResult } from "../agents/critic.js";
import { getGitManager } from "../git/manager.js";
import { deployApp, rollback } from "../deploy/deployer.js";
import { config } from "../core/config.js";
import { childLogger } from "../core/logger.js";
import { runInIteration, rethrowIfLLMStop, isLLMStop, isGlobalLLMStop, iterationUsage, remainingIterationCalls } from "../llm/budget.js";
import { nanoid } from "nanoid";
import { enterStep, endStep, skipStep } from "../core/steps.js";
import { parseAnalysis, isBriefComplete, contractGaps, contractFrom, type IdeaAnalysis } from "../core/idea-queue.js";
import { readdirSync, readFileSync, statSync } from "fs";
import { resolve, relative } from "path";

const log = childLogger("cycle");

type CyclePhase =
  | "pending"
  | "observing"
  | "strategizing"
  | "planning"
  | "building"
  | "evaluating"
  | "committing"
  | "deploying"
  | "learning"
  | "completed"
  | "failed"
  | "rejected";

export interface CycleResult {
  cycleId: string;
  /** no_work: nothing eligible to build and no refill allowed; no cycle row is created. */
  status: "completed" | "failed" | "rejected" | "no_work";
  /** The backlog item this cycle worked on (queue pick or strategist refill). */
  ideaId?: string;
  improvement?: string;
  commitSha?: string;
  pushStatus?: string;
  deployStatus?: string;
  qualityBefore?: number;
  qualityAfter?: number;
  tokensUsed: number;
  requestCount?: number;
  error?: string;
  /** False when the change shipped but did not deliver the whole goal. */
  goalMet?: boolean;
  goalGaps?: string[];
  /**
   * Stopped because the LLM could not or may not be called (quota, circuit
   * breaker, daily budget, outage). Not the idea's fault: no attempt is used.
   */
  quotaPaused?: boolean;
  /** Stopped by the cycle timeout or a cancel request. */
  timedOut?: boolean;
}

class CycleCancelled extends Error {
  constructor(msg: string) { super(msg); this.name = "CycleCancelled"; }
}
/** Cycles the timeout gave up on; they stop at their next phase change. */
const cancelledCycles = new Set<string>();

/** State-machine step recorded for each phase (iteration_steps). */
const STEP_FOR_PHASE: Partial<Record<CyclePhase, string>> = {
  observing: "collecting",
  strategizing: "selecting",
  planning: "planning",
  building: "implementing",
  evaluating: "verifying",
  committing: "integrating",
  deploying: "deploying",
  learning: "recording",
};

async function updatePhase(cycleId: string, phase: CyclePhase, extra?: Record<string, unknown>) {
  if (cancelledCycles.has(cycleId) && phase !== "failed") throw new CycleCancelled("Cycle was cancelled after timing out");
  const step = STEP_FOR_PHASE[phase];
  if (step) enterStep(cycleId, step);
  else if (phase === "completed") endStep(cycleId, "succeeded");
  else if (phase === "failed" || phase === "rejected") endStep(cycleId, "failed", undefined, String(extra?.errorMessage ?? phase));
  const updates: Record<string, unknown> = { phase, status: phase === "failed" || phase === "rejected" ? phase : "running" };
  if (phase === "completed") updates.status = "completed";
  if (extra) Object.assign(updates, extra);
  await db.update(schema.evolutionCycles).set(updates as never).where(eq(schema.evolutionCycles.id, cycleId));
}

/** LLM usage for the cycle row, from the budget ledger (every HTTP request, failures included). */
function usageFields(cycleId: string) {
  const u = iterationUsage(cycleId);
  return { tokensConsumed: u.tokens, requestCount: u.calls, estimatedCost: u.cost };
}

const CYCLE_TIMEOUT_MS = config.evolution.cycleTimeoutMinutes * 60 * 1000;

export interface UserIdea {
  title: string;
  description: string;
  category?: string;
  /** Set when the idea came from the idea queue */
  ideaId?: string;
}

/** Cancel a running cycle by id: in-flight LLM requests are aborted, the cycle stops at its next step. */
const runningControllers = new Map<string, AbortController>();
export function cancelCycle(cycleId: string): boolean {
  const ctl = runningControllers.get(cycleId);
  if (!ctl) return false;
  cancelledCycles.add(cycleId);
  ctl.abort();
  return true;
}

export async function runCycle(projectId: string, userIdea?: UserIdea): Promise<CycleResult> {
  const ctl: { cycleId: string | null; abort: AbortController } = { cycleId: null, abort: new AbortController() };
  const inner = runCycleInner(projectId, userIdea, ctl);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((r) => { timer = setTimeout(() => r("timeout"), CYCLE_TIMEOUT_MS); });
  const first = await Promise.race([inner, timeout]);
  clearTimeout(timer);
  if (first !== "timeout") return first;

  // Timed out: abort the in-flight LLM request and stop at the next phase
  // change, then wait for it so two cycles never overlap.
  const msg = `Cycle timed out after ${config.evolution.cycleTimeoutMinutes} minutes`;
  log.warn({ cycleId: ctl.cycleId }, msg + " — stopping it");
  if (ctl.cycleId) cancelledCycles.add(ctl.cycleId);
  ctl.abort.abort();
  await Promise.race([inner.catch(() => null), new Promise((r) => setTimeout(r, 6 * 60_000))]);
  if (ctl.cycleId) {
    await db.update(schema.evolutionCycles).set({
      status: "failed", phase: "failed", completedAt: new Date().toISOString(), errorMessage: msg, lessonsLearned: msg, ...usageFields(ctl.cycleId),
    } as never).where(and(eq(schema.evolutionCycles.id, ctl.cycleId), sql`${schema.evolutionCycles.status} != 'completed'`));
    cancelledCycles.delete(ctl.cycleId);
  }
  return { cycleId: ctl.cycleId || "", status: "failed", tokensUsed: 0, error: msg, timedOut: true };
}

async function runCycleInner(projectId: string, userIdea: UserIdea | undefined, ctl: { cycleId: string | null; abort: AbortController }): Promise<CycleResult> {
  const now = new Date().toISOString();
  const git = getGitManager();

  const project = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).limit(1);
  if (!project.length) throw new Error(`Project ${projectId} not found`);
  const proj = project[0];

  const lastCycle = await db
    .select()
    .from(schema.evolutionCycles)
    .where(eq(schema.evolutionCycles.projectId, projectId))
    .orderBy(desc(schema.evolutionCycles.cycleNumber))
    .limit(1);

  const cycleNumber = (lastCycle[0]?.cycleNumber || 0) + 1;
  const cycleId = nanoid();
  ctl.cycleId = cycleId;
  runningControllers.set(cycleId, ctl.abort);

  await db.insert(schema.evolutionCycles).values({
    id: cycleId,
    projectId,
    cycleNumber,
    status: "running",
    phase: "pending",
    previousVersion: proj.currentVersion || "0.0.0",
    startedAt: now,
    createdAt: now,
  });

  { const { setCycleId } = await import("./state.js"); setCycleId(cycleId); }

  if (userIdea?.ideaId) {
    const { markIdeaStarted } = await import("../core/idea-queue.js");
    await markIdeaStarted(userIdea.ideaId, cycleId).catch(() => {});
  }

  await db.insert(schema.auditLog).values({
    id: nanoid(),
    action: "cycle_started",
    details: `Cycle ${cycleNumber} started`,
    cycleId,
    createdAt: now,
  });

  // Every LLM call below is attributed to this cycle and limited by the
  // per-iteration budget; the abort signal cancels in-flight requests.
  try {
    return await runInIteration({ iterationId: cycleId, signal: ctl.abort.signal }, () =>
      runPhases({ cycleId, projectId, proj, userIdea, git }));
  } finally {
    runningControllers.delete(cycleId);
  }
}

async function runPhases(args: {
  cycleId: string;
  projectId: string;
  proj: typeof schema.projects.$inferSelect;
  userIdea: UserIdea | undefined;
  git: ReturnType<typeof getGitManager>;
}): Promise<CycleResult> {
  const { cycleId, projectId, proj, userIdea, git } = args;
  let worktree: { path: string; branch: string } | null = null;
  let ideaId: string | undefined = userIdea?.ideaId;

  try {
    // Phase 1: Observe
    await updatePhase(cycleId, "observing");
    log.info({ cycleId }, "Phase 1: Observing");

    let observations: Awaited<ReturnType<typeof observe>>;
    try {
      observations = await observe(projectId, cycleId, proj.appDir);
    } catch (obsErr) {
      rethrowIfLLMStop(obsErr);
      // Non-LLM failure (e.g. a file read): continue on deterministic facts only.
      log.warn({ error: (obsErr as Error).message }, "Observation failed — using minimal baseline");
      observations = {
        observations: [],
        appSummary: "Application under autonomous evolution",
        qualityScore: 30,
        qualityDimensions: { functionality: null, correctness: null, accessibility: null, performance: null, security: null, testCoverage: null, reliability: null },
        roadmap: { currentStageId: "foundation", currentStageName: "Foundation", currentStageGoals: [], stageProgress: [], overallProgress: 0, failingGates: [] },
      };
    }

    await updatePhase(cycleId, "observing", {
      observation: JSON.stringify(observations.observations),
      qualityBefore: observations.qualityScore,
    });

    // Phase 2: Strategize (skipped when the idea comes from the queue or the user)
    await updatePhase(cycleId, "strategizing");
    log.info({ cycleId, userIdea: userIdea?.title }, "Phase 2: Strategizing");

    let strategy: Awaited<ReturnType<typeof strategize>>;
    if (userIdea) {
      log.info({ title: userIdea.title }, "Using queued/user idea — skipping strategist");
      const userIdeaObj = {
        title: userIdea.title,
        description: userIdea.description || userIdea.title,
        category: (userIdea.category || "feature") as "feature",
        impact: 9, confidence: 10, effort: 4, strategicValue: 9,
        reason: userIdea.ideaId ? "Picked from the idea queue" : "User-requested feature",
      };
      strategy = {
        ideas: [userIdeaObj],
        selectedIdea: userIdeaObj,
        selectionReason: userIdea.ideaId ? `Next in the idea queue: "${userIdea.title}"` : `User requested: "${userIdea.title}"`,
        noActionJustification: undefined,
        flaggedForReview: false,
        dismissedFindings: [],
      };
    } else {
      // Backlog refill (the caller checked refillAllowed). No deterministic
      // stand-in: if the strategist can't decide, nothing is built.
      strategy = await strategize(projectId, cycleId, observations);
    }
    ideaId = userIdea?.ideaId ?? strategy.selectedIdeaId;

    if (!strategy.selectedIdea) {
      throw new Error(`No actionable idea selected${strategy.noActionJustification ? `: ${strategy.noActionJustification.slice(0, 300)}` : ""}. Nothing was built.`);
    }
    const selectedIdea = strategy.selectedIdea;

    await updatePhase(cycleId, "strategizing", {
      ideasConsidered: JSON.stringify(strategy.ideas),
      selectedImprovement: selectedIdea.title,
      selectionReason: strategy.selectionReason,
    });

    // Phase 3: Plan
    await updatePhase(cycleId, "planning");
    log.info({ cycleId, idea: selectedIdea.title }, "Phase 3: Planning");

    // Merged plan step: an item with a complete brief (steps, acceptance
    // criteria, test plan) is built from it with no LLM call. Otherwise one
    // planner call produces the plan AND the missing contract, which is saved
    // on the item. Nothing is built without acceptance criteria and a test plan.
    const ideaRow = ideaId ? (await db.select().from(schema.ideas).where(eq(schema.ideas.id, ideaId)))[0] : undefined;
    const analysis = parseAnalysis(ideaRow?.analysis);
    let implPlan: ImplementationPlan;
    if (analysis && isBriefComplete(analysis)) {
      implPlan = planFromContract(proj.appDir, selectedIdea, {
        spec: analysis.spec, acceptance: analysis.acceptance, testPlan: analysis.testPlan,
        userProblem: analysis.userProblem, expectedOutcome: analysis.expectedOutcome, definitionOfDone: analysis.definitionOfDone,
      });
      skipStep(cycleId, "planner_call", "The brief already has steps, acceptance criteria and a test plan");
    } else {
      implPlan = await plan(proj.appDir, selectedIdea, observations);
      // Keep what the item already had; fill only the gaps.
      const merged: IdeaAnalysis = {
        ...(analysis || {}),
        summary: analysis?.summary || selectedIdea.description.slice(0, 600),
        spec: analysis?.spec?.length ? analysis.spec : implPlan.steps.map((st) => st.description),
        acceptance: analysis?.acceptance?.length ? analysis.acceptance : implPlan.acceptanceCriteria,
        risks: analysis?.risks || [],
        verdict: analysis?.verdict || "build",
        verdictReason: analysis?.verdictReason || "Planned in an iteration",
      };
      const fromPlan = contractFrom(implPlan);
      merged.userProblem ||= fromPlan.userProblem;
      merged.expectedOutcome ||= fromPlan.expectedOutcome;
      if (!merged.testPlan?.length) merged.testPlan = fromPlan.testPlan;
      merged.definitionOfDone ||= fromPlan.definitionOfDone;
      if (!merged.acceptance?.length) merged.acceptance = implPlan.acceptanceCriteria;
      implPlan.acceptanceCriteria = merged.acceptance;
      implPlan.testPlan = merged.testPlan;
      if (ideaId) {
        await db.update(schema.ideas).set({ analysis: JSON.stringify(merged), updatedAt: new Date().toISOString() }).where(eq(schema.ideas.id, ideaId));
      }
      const gaps = contractGaps(merged).filter((g) => g === "acceptance criteria" || g === "test plan");
      if (gaps.length) throw new Error(`The plan has no ${gaps.join(" and no ")}, so nothing was built`);
    }

    await updatePhase(cycleId, "planning", {
      implementationPlan: JSON.stringify(implPlan),
    });

    // Isolation: every change is built in its own worktree. If one can't be
    // created the cycle stops; it never edits the live app in place.
    await updatePhase(cycleId, "building");
    try {
      worktree = await git.createWorktree(cycleId);
    } catch (e) {
      throw new Error(`Could not create an isolated worktree, so nothing was changed: ${(e as Error).message}`);
    }
    const appRelative = relative(process.cwd(), proj.appDir);
    const buildDir = resolve(worktree.path, appRelative);
    log.info({ buildDir, appRelative }, "Worktree build directory");

    // Baseline: the checks on the untouched code, so failures that already
    // existed don't block every change (only regressions do). No LLM involved.
    let baseline: Checks | null = null;
    try {
      baseline = await runChecks(buildDir);
    } catch (e) {
      log.warn({ error: (e as Error).message }, "Baseline checks could not run — every failing check will block");
    }

    // Phase 4 & 5: Build and Evaluate. Retries are bounded by
    // EVOLVE_MAX_BUILD_RETRIES and by the iteration's remaining LLM budget.
    const maxRetries = config.evolution.maxBuildRetries;
    let evalResult: EvaluationResult | undefined;
    let buildResult: Awaited<ReturnType<typeof build>> | undefined;
    let lastRejection = "";
    let previousAttempt: { rejectionReason: string; feedback: string; attempt: number } | undefined;
    const safePlan = {
      ...implPlan,
      steps: Array.isArray(implPlan.steps) ? implPlan.steps : [],
      filesToCreate: Array.isArray(implPlan.filesToCreate) ? implPlan.filesToCreate : [],
      filesToModify: Array.isArray(implPlan.filesToModify) ? implPlan.filesToModify : [],
      filesToDelete: Array.isArray(implPlan.filesToDelete) ? implPlan.filesToDelete : [],
    };

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      if (attempt > 1) {
        // A repair needs an implement call and a review call.
        if (remainingIterationCalls() < 2) {
          log.warn({ cycleId, attempt }, "Not enough LLM budget left in this iteration for another attempt");
          break;
        }
        // The repair builds on the previous attempt's files: the Builder sees
        // them and the concrete failure output, and fixes them in place.
      }

      await updatePhase(cycleId, "building");
      log.info({ cycleId, attempt, maxRetries }, attempt > 1 ? `Phase 4: Rebuilding (attempt ${attempt}/${maxRetries})` : "Phase 4: Building");

      const experimentId = nanoid();
      await db.insert(schema.experiments).values({
        id: experimentId,
        cycleId,
        ideaId: null,
        worktreePath: worktree.path,
        branchName: worktree.branch,
        status: "running",
        createdAt: new Date().toISOString(),
      });

      buildResult = await build(buildDir, safePlan, previousAttempt);

      await db
        .update(schema.experiments)
        .set({
          status: buildResult.filesChanged.length ? "completed" : "failed",
          filesChanged: JSON.stringify(buildResult.filesChanged),
          linesAdded: buildResult.linesAdded,
          linesRemoved: buildResult.linesRemoved,
          implementationLog: buildResult.log,
          completedAt: new Date().toISOString(),
        })
        .where(eq(schema.experiments.id, experimentId));

      if (buildResult.filesChanged.length === 0) {
        // No change is a failed attempt, never a reason to commit filler.
        lastRejection = buildResult.rejectedPaths.length
          ? `Every change was refused (outside the app directory): ${buildResult.rejectedPaths.join(", ")}`
          : "The build produced no file changes";
        log.warn({ cycleId, attempt }, lastRejection);
        previousAttempt = { rejectionReason: lastRejection, feedback: buildResult.log, attempt };
        evalResult = undefined;
        continue;
      }

      await updatePhase(cycleId, "building", {
        filesModified: JSON.stringify(buildResult.filesChanged),
      });

      // Evaluate
      await updatePhase(cycleId, "evaluating");
      log.info({ cycleId, attempt }, `Phase 5: Evaluating (attempt ${attempt}/${maxRetries})`);

      evalResult = await evaluate(buildDir, buildResult, selectedIdea, safePlan, baseline);

      await db.insert(schema.evaluations).values({
        id: nanoid(),
        experimentId,
        cycleId,
        typescriptCheck: JSON.stringify(evalResult.typescriptCheck),
        buildCheck: JSON.stringify(evalResult.buildCheck),
        unitTests: JSON.stringify(evalResult.testCheck),
        overallResult: evalResult.overallPassed ? "passed" : "failed",
        qualityScore: evalResult.codeReview.qualityScore,
        criticFeedback: JSON.stringify({
          feedback: evalResult.codeReview.feedback,
          findings: evalResult.codeReview.findings,
          blocking: evalResult.blockingFailures,
          preExisting: evalResult.preExistingFailures,
          reviewSkipped: evalResult.reviewSkipped,
        }),
        rejected: !evalResult.overallPassed,
        rejectionReason: evalResult.rejectionReason || null,
        createdAt: new Date().toISOString(),
      });

      const goal = evalResult.codeReview;
      if (evalResult.overallPassed && (goal.goalMet || attempt >= maxRetries)) {
        log.info({ cycleId, attempt, goalMet: goal.goalMet }, "Evaluation passed");
        break;
      }
      if (evalResult.overallPassed && !goal.goalMet) {
        if (remainingIterationCalls() < 2) {
          log.info({ cycleId, attempt }, "Change is safe but incomplete; no budget for another attempt — keeping it as partial progress");
          break;
        }
        log.warn({ cycleId, attempt, gaps: goal.goalGaps }, "Change is safe but did not deliver the goal — retrying with the gaps");
        previousAttempt = {
          rejectionReason: "The change did not deliver the goal",
          feedback: `Still missing:\n${goal.goalGaps.map((g) => `- ${g}`).join("\n") || "- " + goal.feedback}\nCreate every planned file and wire it into the app.`,
          attempt,
        };
        // Keep this passing attempt unless a better one replaces it.
        continue;
      }

      lastRejection = evalResult.rejectionReason || "Rejected";
      if (attempt < maxRetries) {
        log.warn({ cycleId, attempt, reason: lastRejection }, `Attempt ${attempt} rejected, retrying with feedback`);
        previousAttempt = {
          rejectionReason: lastRejection,
          feedback: evalResult.codeReview.feedback,
          attempt,
        };
        await addMemory(projectId, "retry", `Attempt ${attempt} for "${selectedIdea.title}" rejected: ${lastRejection}. Retrying.`);
      }
    }

    if (!evalResult || !evalResult.overallPassed || !buildResult) {
      // Rejected: discard the worktree and its branch. Nothing reaches the app.
      await git.discardWorktree(worktree);
      worktree = null;
      const reason = evalResult?.rejectionReason || lastRejection || "No acceptable change was produced";

      await updatePhase(cycleId, "rejected", {
        testResults: evalResult ? JSON.stringify(evalResult) : null,
        qualityAfter: evalResult?.codeReview.qualityScore ?? null,
        completedAt: new Date().toISOString(),
        errorMessage: reason,
        lessonsLearned: `Rejected: ${reason}`,
        ...usageFields(cycleId),
      });

      await addMemory(projectId, "failure", `Rejected: ${selectedIdea.title} - ${reason}`);
      await db.update(schema.projects).set({
        totalCycles: sql`${schema.projects.totalCycles} + 1`,
        failedCycles: sql`${schema.projects.failedCycles} + 1`,
        updatedAt: new Date().toISOString(),
      }).where(eq(schema.projects.id, projectId));

      const usage = iterationUsage(cycleId);
      return {
        cycleId,
        ideaId,
        status: "rejected",
        improvement: selectedIdea.title,
        qualityBefore: observations.qualityScore,
        qualityAfter: evalResult?.codeReview.qualityScore,
        tokensUsed: usage.tokens,
        requestCount: usage.calls,
        error: reason,
        goalMet: false,
        goalGaps: evalResult?.codeReview.goalGaps?.length ? evalResult.codeReview.goalGaps : [reason],
      };
    }

    // Phase 6: Commit
    await updatePhase(cycleId, "committing");
    log.info({ cycleId }, "Phase 6: Committing");

    const commitMessage = generateCommitMessage(selectedIdea);
    const commitResult = await git.commitChanges(commitMessage, worktree.path);

    // A merge that fails stops the cycle: nothing is pushed or deployed.
    try {
      await git.mergeExperiment(worktree.branch);
    } catch (e) {
      await git.discardWorktree(worktree);
      worktree = null;
      throw new Error(`Merging the change failed, so it was not pushed or deployed: ${(e as Error).message}`);
    }
    await git.removeWorktree(worktree.path);
    const mergedBranch = worktree.branch;
    worktree = null;

    const commitId = nanoid();
    await db.insert(schema.commits).values({
      id: commitId,
      cycleId,
      sha: commitResult.sha,
      message: commitMessage,
      branch: mergedBranch,
      filesChanged: commitResult.filesChanged,
      insertions: commitResult.insertions,
      deletions: commitResult.deletions,
      createdAt: new Date().toISOString(),
    });

    await updatePhase(cycleId, "committing", { commitSha: commitResult.sha });

    // Push evolved files to GitHub via API (git push fails on Render — no remote in worktree)
    let pushResult: { success: boolean; error?: string };
    try {
      const { pushEvolvedFiles } = await import("../db/persist.js");
      pushResult = await pushEvolvedFiles(proj.appDir, buildResult.filesChanged);
    } catch (e) {
      pushResult = { success: false, error: (e as Error).message };
    }
    await db
      .update(schema.commits)
      .set({ pushed: pushResult.success, pushError: pushResult.error || null })
      .where(eq(schema.commits.id, commitId));
    await updatePhase(cycleId, "committing", {
      pushStatus: pushResult.success ? "pushed via API" : `failed: ${pushResult.error}`,
    });

    // Phase 7: Deploy
    await updatePhase(cycleId, "deploying");
    log.info({ cycleId }, "Phase 7: Deploying");

    const deployResult = await deployApp(cycleId, proj.appDir);
    await updatePhase(cycleId, "deploying", {
      deployStatus: deployResult.status,
    });

    if (deployResult.status === "failed" && deployResult.previousVersion) {
      await rollback(deployResult.previousVersion);
    }

    // Capture snapshot of the app after successful changes
    const newVersion = bumpVersion(proj.currentVersion || "0.0.0");
    try {
      await captureSnapshot(cycleId, newVersion, proj.appDir);
    } catch (e) {
      log.warn("Snapshot capture failed: %s", (e as Error).message);
    }

    // Phase 8: Learn
    await updatePhase(cycleId, "learning");
    log.info({ cycleId }, "Phase 8: Learning");
    const goalMet = evalResult.codeReview.goalMet !== false;
    const goalGaps = evalResult.codeReview.goalGaps || [];
    const planNote = (implPlan as { planSource?: string; planError?: string }).planSource === "brief"
      ? ` Plan built from the idea brief (planner failed: ${String((implPlan as { planError?: string }).planError || "").slice(0, 160)}).` : "";
    const preNote = evalResult.preExistingFailures.length ? ` Pre-existing failures (not caused by this change): ${evalResult.preExistingFailures.join("; ")}.` : "";
    const lessons = goalMet
      ? `Successfully implemented: ${selectedIdea.title}. Quality: ${evalResult.codeReview.qualityScore}/100.${planNote}${preNote}`
      : `Partly implemented: ${selectedIdea.title}. Shipped safe progress, but the goal is not done yet. Missing: ${goalGaps.join("; ") || "see reviewer feedback"}.${planNote}${preNote}`;

    await addMemory(projectId, "success", `Improvement: ${selectedIdea.title} - ${selectedIdea.description}`);

    // Complete
    await updatePhase(cycleId, "completed", {
      qualityAfter: evalResult.codeReview.qualityScore,
      newVersion: newVersion,
      completedAt: new Date().toISOString(),
      lessonsLearned: lessons,
      testResults: JSON.stringify(evalResult),
      ...usageFields(cycleId),
    });

    await db
      .update(schema.projects)
      .set({
        currentVersion: newVersion,
        qualityScore: evalResult.codeReview.qualityScore,
        totalCycles: sql`${schema.projects.totalCycles} + 1`,
        successfulCycles: sql`${schema.projects.successfulCycles} + 1`,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(schema.projects.id, projectId));

    log.info({ cycleId, version: newVersion, sha: commitResult.sha }, "Cycle completed successfully");

    const usage = iterationUsage(cycleId);
    return {
      cycleId,
      ideaId,
      status: "completed",
      improvement: selectedIdea.title,
      commitSha: commitResult.sha,
      pushStatus: pushResult.success ? "pushed" : "failed",
      deployStatus: deployResult.status,
      qualityBefore: observations.qualityScore,
      qualityAfter: evalResult.codeReview.qualityScore,
      tokensUsed: usage.tokens,
      requestCount: usage.calls,
      goalMet,
      goalGaps,
    };
  } catch (error) {
    if (worktree) await git.discardWorktree(worktree).catch(() => {});
    const llmStop = isLLMStop(error);
    const globalStop = isGlobalLLMStop(error);
    const msg = llmStop
      ? `Stopped: ${(error as Error).message}. Nothing was changed.`
      : error instanceof Error ? error.message : String(error);
    log.error({ cycleId, error: msg }, llmStop ? "Cycle stopped — LLM unavailable or over budget" : "Cycle failed");

    await updatePhase(cycleId, "failed", {
      completedAt: new Date().toISOString(),
      errorMessage: msg,
      lessonsLearned: `Cycle failed: ${msg}`,
      ...usageFields(cycleId),
    });

    await db
      .update(schema.projects)
      .set({
        totalCycles: sql`${schema.projects.totalCycles} + 1`,
        failedCycles: sql`${schema.projects.failedCycles} + 1`,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(schema.projects.id, projectId));

    const usage = iterationUsage(cycleId);
    return { cycleId, ideaId, status: "failed", tokensUsed: usage.tokens, requestCount: usage.calls, error: msg, quotaPaused: globalStop, timedOut: error instanceof CycleCancelled };
  }
}


function generateCommitMessage(idea: { title: string; category: string; description: string }): string {
  const typeMap: Record<string, string> = {
    ui: "feat(ui)",
    ux: "feat(ux)",
    feature: "feat",
    architecture: "refactor",
    performance: "perf",
    security: "fix(security)",
    testing: "test",
    accessibility: "feat(a11y)",
    design: "style",
  };
  const prefix = typeMap[idea.category] || "feat";
  return `${prefix}: ${idea.title}\n\n${idea.description}\n\n[auto-evolved]`;
}

function bumpVersion(version: string): string {
  const parts = version.split(".").map(Number);
  parts[2] = (parts[2] || 0) + 1;
  return parts.join(".");
}

async function addMemory(projectId: string, category: string, content: string) {
  const now = new Date().toISOString();
  await db.insert(schema.memories).values({
    id: nanoid(),
    projectId,
    category,
    content,
    importance: category === "failure" ? 7 : 5,
    createdAt: now,
    updatedAt: now,
  });
}

function collectFiles(dir: string, base: string): { path: string; content: string }[] {
  const results: { path: string; content: string }[] = [];
  const SKIP = new Set(["node_modules", ".git", "dist", "build", ".next", ".cache"]);
  const MAX_SIZE = 100_000;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(entry.name) || entry.name.startsWith(".")) continue;
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...collectFiles(full, base));
      } else {
        try {
          const st = statSync(full);
          if (st.size > MAX_SIZE) continue;
          const content = readFileSync(full, "utf-8");
          results.push({ path: relative(base, full), content });
        } catch {}
      }
    }
  } catch {}
  return results;
}

async function captureSnapshot(cycleId: string, version: string, appDir: string) {
  const now = new Date().toISOString();
  const files = collectFiles(appDir, appDir);
  log.info({ cycleId, files: files.length }, "Capturing version snapshot");
  for (const f of files) {
    await db.insert(schema.versionSnapshots).values({
      id: nanoid(),
      cycleId,
      version,
      filePath: f.path,
      content: f.content,
      createdAt: now,
    });
  }
}
