import { Router, type Request, type Response } from "express";
import { db, schema, sqlite } from "../db/index.js";
import { eq, desc, sql, count } from "drizzle-orm";
import { getWorkerStatus, getRunning, setRunning, setCycleId } from "../worker/state.js";
import { getOperatingMode, setOperatingMode, normaliseMode, OPERATING_MODES, MODE_INFO, kindsFor } from "../core/modes.js";
import { getSteps } from "../core/steps.js";
import { saveSnapshot, snapshotFiles, snapshotFile, snapshotVersions } from "../db/snapshots.js";
import { getDeployStatus } from "../deploy/deployer.js";
import { runCycle, cancelCycle, type UserIdea, type CycleResult } from "../worker/cycle.js";
import { childLogger } from "../core/logger.js";
import { evaluateRoadmap, ROADMAP } from "../core/roadmap.js";
import { config } from "../core/config.js";
import { scheduleBackup, backupStatus } from "../db/persist.js";
import { quotaPause, clearQuotaPause } from "../llm/quota.js";
import { budgetStatus, recentCalls, setPolicy, closeBreaker, openBreaker, canSpend, type BudgetPolicy } from "../llm/budget.js";
import { getSchedulerSettings, setSchedulerSettings, schedulerStatus, runIteration } from "../core/scheduler.js";
import { lockStatus, ITERATION_LOCK } from "../core/lock.js";
import { deployGateStatus, triggerDeploy, checkForUpdates, holdForDeploy } from "../deploy/update-gate.js";
import { refillAllowed, findDuplicate, submitIdea, queueIdea, dismissIdea, moveIdea, editIdea, analyseIdea, claimNext, finishIdea, getBoard, getIdea, peekNext, ideaBrief, autoFill, getAutoplan, setAutoplan } from "../core/idea-queue.js";

const log = childLogger("api");
export const apiRouter = Router();

apiRouter.get("/status", async (_req, res) => {
  const projects = await db.select().from(schema.projects).limit(1);
  const project = projects[0];
  const worker = { ...getWorkerStatus(), maxCyclesPerDay: getSchedulerSettings().maxRunsPerDay };
  const deploy = getDeployStatus();
  const budget = budgetStatus();
  const llmStats = { requests: budget.today.calls, tokens: budget.today.tokens, failed: budget.today.failed, refused: budget.today.refused, breaker: budget.breaker.state };

  const todayCycles = await db
    .select({ count: count() })
    .from(schema.evolutionCycles)
    .where(sql`date(${schema.evolutionCycles.createdAt}) = date('now')`);

  res.json({
    project: project || null,
    worker,
    deploy,
    llm: llmStats,
    todayCycles: todayCycles[0]?.count || 0,
    deployGate: deployGateStatus(),
    llmPause: quotaPause(),
    scheduler: { enabled: getSchedulerSettings().enabled, nextRunAt: schedulerStatus().nextRunAt },
  });
});

apiRouter.get("/cycles", async (req, res) => {
  const limit = parseInt(req.query.limit as string) || 20;
  const offset = parseInt(req.query.offset as string) || 0;
  const status = req.query.status as string;

  const cycles = status
    ? await db
        .select()
        .from(schema.evolutionCycles)
        .where(eq(schema.evolutionCycles.status, status))
        .orderBy(desc(schema.evolutionCycles.createdAt))
        .limit(limit)
        .offset(offset)
    : await db
        .select()
        .from(schema.evolutionCycles)
        .orderBy(desc(schema.evolutionCycles.createdAt))
        .limit(limit)
        .offset(offset);
  const total = await db.select({ count: count() }).from(schema.evolutionCycles);
  res.json({ cycles, total: total[0]?.count || 0 });
});

apiRouter.get("/cycles/:id", async (req, res) => {
  const cycle = await db
    .select()
    .from(schema.evolutionCycles)
    .where(eq(schema.evolutionCycles.id, req.params.id))
    .limit(1);

  if (!cycle.length) return res.status(404).json({ error: "Cycle not found" });

  const [observations, experiments, evaluations, commits, deployments] = await Promise.all([
    db.select().from(schema.observations).where(eq(schema.observations.cycleId, req.params.id)),
    db.select().from(schema.experiments).where(eq(schema.experiments.cycleId, req.params.id)),
    db.select().from(schema.evaluations).where(eq(schema.evaluations.cycleId, req.params.id)),
    db.select().from(schema.commits).where(eq(schema.commits.cycleId, req.params.id)),
    db.select().from(schema.deployments).where(eq(schema.deployments.cycleId, req.params.id)),
  ]);

  res.json({ ...cycle[0], observations, experiments, evaluations, commits, deployments });
});

apiRouter.get("/ideas", async (_req, res) => {
  const ideas = await db.select().from(schema.ideas).orderBy(desc(schema.ideas.priorityScore)).limit(50);
  res.json(ideas);
});

apiRouter.get("/memories", async (_req, res) => {
  const memories = await db.select().from(schema.memories).orderBy(desc(schema.memories.importance)).limit(50);
  res.json(memories);
});

apiRouter.get("/usage", async (_req, res) => {
  const usage = await db.select().from(schema.modelUsage).orderBy(desc(schema.modelUsage.createdAt)).limit(100);
  const totals = await db
    .select({
      totalRequests: count(),
      totalInputTokens: sql<number>`sum(${schema.modelUsage.inputTokens})`,
      totalOutputTokens: sql<number>`sum(${schema.modelUsage.outputTokens})`,
      totalCost: sql<number>`sum(${schema.modelUsage.estimatedCost})`,
    })
    .from(schema.modelUsage);
  res.json({ usage, totals: totals[0] });
});

apiRouter.get("/audit", async (_req, res) => {
  const logs = await db.select().from(schema.auditLog).orderBy(desc(schema.auditLog.createdAt)).limit(100);
  res.json(logs);
});

apiRouter.get("/config", async (_req, res) => {
  const configs = await db.select().from(schema.systemConfig);
  res.json(configs);
});

// Only plain settings may be written here. Engine state (quota pause, breaker,
// scheduler, budget policy, mode) has dedicated, validated endpoints.
const WRITABLE_CONFIG_KEYS = new Set(["idea_autoplan", "idea_autoplan_depth"]);

apiRouter.post("/config", async (req, res) => {
  const { key, value } = req.body || {};
  if (!key || value === undefined) return res.status(400).json({ error: "key and value required" });
  if (!WRITABLE_CONFIG_KEYS.has(String(key))) return res.status(400).json({ error: `"${key}" can't be set here. Writable keys: ${[...WRITABLE_CONFIG_KEYS].join(", ")}` });
  await db
    .insert(schema.systemConfig)
    .values({ key, value: String(value), updatedAt: new Date().toISOString() })
    .onConflictDoUpdate({
      target: schema.systemConfig.key,
      set: { value: String(value), updatedAt: new Date().toISOString() },
    });
  res.json({ ok: true });
});

/**
 * Run one cycle (taking the next queued idea if none is given). Callers must
 * hold the iteration lock: use runIteration() from core/scheduler.ts, which
 * also applies the LLM budget checks. Returns the cycle result.
 */
export async function ensureProjectAndRunCycle(userIdea?: UserIdea): Promise<CycleResult> {
  // Scheduled and "run now" iterations go to the feature-delivery engine.
  // An explicit one-off idea still uses the legacy cycle.
  if (!userIdea && config.evolution.engine === "delivery") return runDeliveryIteration();
  setRunning(true);
  let claimedId: string | undefined;
  let ranCycle = false;
  try {
    // No explicit idea: take the next eligible one from the backlog
    // (deterministic). If there is none, the strategist may refill the
    // backlog at most once a day; otherwise the iteration does nothing.
    if (!userIdea) {
      await autoFill().catch(() => 0);
      const claimed = await claimNext().catch(() => null);
      if (claimed) {
        claimedId = claimed.id;
        userIdea = { title: claimed.title, description: claimed.description, category: claimed.category, ideaId: claimed.id };
        log.info({ idea: claimed.title }, "Building next idea from the queue");
      } else {
        const refill = await refillAllowed();
        if (!refill.ok) {
          log.info({ reason: refill.reason }, "No eligible work and no refill allowed — nothing to do");
          return { cycleId: "", status: "no_work", tokensUsed: 0, requestCount: 0, error: `No eligible work: ${refill.reason}` };
        }
        log.info("Backlog empty — the strategist will refill it");
      }
    } else if (userIdea.ideaId) {
      claimedId = userIdea.ideaId;
    }
    let projects = await db.select().from(schema.projects).limit(1);
    if (!projects.length) {
      const { nanoid } = await import("nanoid");
      const id = nanoid();
      const now = new Date().toISOString();
      await db.insert(schema.projects).values({
        id,
        name: "Evolving App",
        description: "An application that improves itself autonomously",
        appDir: config.app.dir,
        identity: "A modern web application that continuously evolves",
        createdAt: now,
        updatedAt: now,
      });
      projects = await db.select().from(schema.projects).limit(1);
    }
    try {
      ranCycle = true;
      const result = await runCycle(projects[0].id, userIdea);
      const finishedId = claimedId ?? result.ideaId;
      if (finishedId) await finishIdea(finishedId, result).catch(() => {});
      return result;
    } catch (e) {
      if (claimedId) await finishIdea(claimedId, { status: "failed", error: (e as Error).message }).catch(() => {});
      throw e;
    }
  } finally {
    setRunning(false);
    setCycleId(null);
    // Back up only when a cycle actually ran (not for "no work" ticks); uploads are coalesced.
    if (ranCycle) scheduleBackup(15_000, "after evolution cycle");
  }
}

async function runDeliveryIteration(): Promise<CycleResult> {
  setRunning(true);
  try {
    const { runDelivery } = await import("../delivery/engine.js");
    const r = await runDelivery("schedule");
    setCycleId(null);
    void import("../notify/telegram.js").then((t) => t.notifyAfterRun(r.status)).catch(() => undefined);
    const status = r.status === "SUCCEEDED" ? "completed" : r.status === "NO_WORK" ? "no_work" : r.status === "PARTIALLY_SUCCEEDED" ? "partial" : "failed";
    return { cycleId: r.iterationId, status: status as CycleResult["status"], tokensUsed: 0, commitSha: r.commitSha, error: r.status === "SUCCEEDED" ? undefined : `${r.status}${r.error ? `: ${r.error}` : ""}` };
  } finally {
    setRunning(false);
    setCycleId(null);
    scheduleBackup(15_000, "after delivery iteration", { urgent: true }); // at most one a day; a redeploy must not lose it
  }
}

// ---------- Feature delivery ----------
apiRouter.get("/delivery/current", async (_req, res) => {
  const { sqlite } = await import("../db/index.js");
  const B = await import("../delivery/backlog.js");
  const { nextRetry } = await import("../delivery/retry.js");
  const { remainingCalls, budgetStatus } = await import("../llm/budget.js");
  const it = sqlite.prepare("SELECT id, trigger, feature_id, milestone_id, status, state, agent, attempt, next_retry_at, failure_class, error, commit_sha, tests_added, tests_passed, criteria_total, criteria_passed, started_at, finished_at FROM delivery_iterations ORDER BY started_at DESC LIMIT 1").get() as Record<string, unknown> | undefined;
  const active = (sqlite.prepare("SELECT * FROM features WHERE status = 'active' LIMIT 1").get() as import("../delivery/backlog.js").FeatureRow | undefined)
    ?? (it?.feature_id ? B.getFeature(String(it.feature_id)) ?? undefined : undefined);
  const milestones = active ? B.getMilestones(active.id).map(milestoneView) : [];
  const objective = active?.objective_id ? sqlite.prepare("SELECT title, description FROM objectives WHERE id = ?").get(active.objective_id) : null;
  const pending = sqlite.prepare("SELECT value FROM system_config WHERE key = 'delivery_deploy_pending'").get() as { value: string } | undefined;
  const b = budgetStatus();
  const detail = it ? await iterationDetail(String(it.id)) : null;
  res.json({
    iteration: it ?? null,
    phases: detail?.phases ?? [],
    summary: detail?.summary ?? null,
    running: getRunning(),
    feature: active ? featureView(active) : null,
    objective,
    milestones,
    nextRetry: nextRetry(),
    budget: { remaining: remainingCalls(null), today: b.today, policy: { maxCallsPerIteration: b.policy.maxCallsPerIteration, maxCallsPerDay: b.policy.maxCallsPerDay } },
    deployPending: pending ? JSON.parse(pending.value) : null,
  });
});

function featureView(f: import("../delivery/backlog.js").FeatureRow) {
  const parse = <T>(v: string | null, d: T): T => { try { return v ? JSON.parse(v) : d; } catch { return d; } };
  return { ...f, scores: parse(f.scores, null), acceptance: parse(f.acceptance, []), dependencies: parse(f.dependencies, []), source_idea_ids: parse<string[]>(f.source_idea_ids, []).length };
}
function milestoneView(m: import("../delivery/backlog.js").MilestoneRow) {
  const parse = <T>(v: string | null, d: T): T => { try { return v ? JSON.parse(v) : d; } catch { return d; } };
  const { partial_patch, ...rest } = m;
  return { ...rest, has_partial_work: !!partial_patch, layers: parse(m.layers, []), subtasks: parse(m.subtasks, []), acceptance: parse(m.acceptance, []), test_plan: parse(m.test_plan, []), files: parse(m.files, { create: [], modify: [] }) };
}

apiRouter.get("/delivery/features", async (_req, res) => {
  const B = await import("../delivery/backlog.js");
  res.json({ features: B.listFeatures().map((f) => ({ ...featureView(f), milestones: B.getMilestones(f.id).map((m) => ({ id: m.id, seq: m.seq, title: m.title, status: m.status })) })), quality: B.backlogQuality() });
});

apiRouter.get("/delivery/features/:id", async (req, res) => {
  const B = await import("../delivery/backlog.js");
  const f = B.getFeature(req.params.id);
  if (!f) return res.status(404).json({ error: "Feature not found" });
  res.json({ feature: featureView(f), milestones: B.getMilestones(f.id).map(milestoneView) });
});

apiRouter.post("/delivery/features", async (req, res) => {
  const { title, description, kind } = req.body || {};
  if (!title || String(title).trim().length < 4) return res.status(400).json({ error: "title required" });
  const B = await import("../delivery/backlog.js");
  const dup = B.findFeatureByTitle(String(title));
  if (dup) return res.json({ feature: featureView(dup), duplicate: true });
  const f = B.createFeature({ title: String(title).trim(), description: String(description || title).trim(), kind: kind || "feature", source: "user" });
  res.status(201).json({ feature: featureView(f), duplicate: false });
});

apiRouter.post("/delivery/features/:id/:action", async (req, res) => {
  const B = await import("../delivery/backlog.js");
  const f = B.getFeature(req.params.id);
  if (!f) return res.status(404).json({ error: "Feature not found" });
  const a = req.params.action;
  if (a === "unblock") B.unblockFeature(f.id);
  else if (a === "defer") B.setFeatureStatus(f.id, "deferred", "Deferred by operator");
  else if (a === "activate") {
    const { sqlite } = await import("../db/index.js");
    sqlite.prepare("UPDATE features SET status = CASE WHEN EXISTS (SELECT 1 FROM milestones WHERE feature_id = features.id) THEN 'planned' ELSE 'proposed' END WHERE status = 'active' AND id != ?").run(f.id);
    B.setFeatureStatus(f.id, "active");
  } else return res.status(400).json({ error: "Unknown action" });
  res.json({ feature: featureView(B.getFeature(f.id)!) });
});

apiRouter.post("/delivery/restructure", async (_req, res) => {
  const { restructureBacklog, backlogQuality } = await import("../delivery/backlog.js");
  res.json({ ...restructureBacklog(), quality: backlogQuality() });
});

apiRouter.get("/delivery/iterations", async (req, res) => {
  const { sqlite } = await import("../db/index.js");
  const limit = Math.min(100, Number(req.query.limit) || 30);
  res.json(sqlite.prepare(
    `SELECT d.id, d.trigger, d.status, d.state, d.attempt, d.error, d.commit_sha, d.tests_added, d.criteria_total, d.criteria_passed, d.regression, d.recovered,
            d.started_at, d.finished_at, f.title AS feature_title, m.title AS milestone_title, m.seq AS milestone_seq,
            (SELECT count(*) FROM llm_calls c WHERE c.iteration_id = d.id AND c.status IN ('ok','error')) AS llm_calls
     FROM delivery_iterations d LEFT JOIN features f ON f.id = d.feature_id LEFT JOIN milestones m ON m.id = d.milestone_id
     ORDER BY d.started_at DESC LIMIT ?`).all(limit));
});

/** An iteration's records and the phases built from them (what each phase did, produced and logged). */
async function iterationDetail(id: string) {
  const { sqlite } = await import("../db/index.js");
  const { transitions } = await import("../delivery/state.js");
  const { buildPhases, summarizeRecovery } = await import("../delivery/phases.js");
  const it = sqlite.prepare("SELECT * FROM delivery_iterations WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!it) return null;
  const parse = (v: unknown) => { try { return typeof v === "string" ? JSON.parse(v) : v; } catch { return v; } };
  const trs = transitions(id) as import("../delivery/phases.js").TransitionRow[];
  const attempts = sqlite.prepare("SELECT attempt, operation, status, failure_class, error, root_cause, strategy, started_at, finished_at FROM delivery_attempts WHERE iteration_id = ? ORDER BY attempt").all(id) as import("../delivery/phases.js").AttemptRow[];
  const llm = sqlite.prepare("SELECT agent, model, status, http_status, input_tokens, output_tokens, estimated_cost, duration_ms, error, created_at FROM llm_calls WHERE iteration_id = ? ORDER BY created_at").all(id) as import("../delivery/phases.js").LlmRow[];
  const verification = parse(it.verification);
  return {
    ...it,
    verification,
    transitions: trs,
    attempts,
    llm,
    ...(() => {
      const phases = buildPhases({ status: String(it.status), state: (it.state as string) ?? null, transitions: trs, attempts, llm, verification, commitSha: it.commit_sha as string | null, error: it.error as string | null });
      return { phases, summary: summarizeRecovery(phases, llm) };
    })(),
  };
}

apiRouter.get("/delivery/iterations/:id", async (req, res) => {
  const d = await iterationDetail(req.params.id);
  if (!d) return res.status(404).json({ error: "Iteration not found" });
  res.json(d);
});

apiRouter.get("/delivery/metrics", async (_req, res) => {
  const { deliveryMetrics } = await import("../delivery/metrics.js");
  res.json(deliveryMetrics());
});

// Production deploy of the evolved app is a separate, gated step.
apiRouter.post("/delivery/deploy", async (_req, res) => {
  const { sqlite } = await import("../db/index.js");
  const pending = sqlite.prepare("SELECT value FROM system_config WHERE key = 'delivery_deploy_pending'").get() as { value: string } | undefined;
  if (!pending) return res.status(409).json({ error: "Nothing new to deploy" });
  const { deployApp } = await import("../deploy/deployer.js");
  const p = JSON.parse(pending.value);
  const r = await deployApp(p.iterationId, config.app.dir);
  if (r.status !== "failed") sqlite.prepare("DELETE FROM system_config WHERE key = 'delivery_deploy_pending'").run();
  res.json(r);
});

// Try the AI again now (e.g. after adding keys to the gateway).
apiRouter.post("/llm/resume", (_req, res) => { clearQuotaPause(); closeBreaker("manual resume"); res.json({ ok: true }); });

// ---------- Scheduler ----------
apiRouter.get("/scheduler", (_req, res) => { res.json(schedulerStatus()); });

apiRouter.put("/scheduler", (req, res) => {
  const { enabled, intervalMinutes, maxRunsPerDay } = req.body || {};
  try {
    const s = setSchedulerSettings({
      enabled: typeof enabled === "boolean" ? enabled : undefined,
      intervalMinutes: intervalMinutes !== undefined ? Number(intervalMinutes) : undefined,
      maxRunsPerDay: maxRunsPerDay !== undefined ? Number(maxRunsPerDay) : undefined,
    });
    res.json({ ok: true, ...s, status: schedulerStatus() });
  } catch (e) { res.status(400).json({ error: (e as Error).message }); }
});

// ---------- Product loop: usage, decisions, monthly report ----------

apiRouter.get("/app-usage", async (req, res) => {
  const { usageSummary, activeDays } = await import("../product/usage.js");
  const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
  res.json({ days, activeDays: activeDays(days), areas: usageSummary(days) });
});

apiRouter.get("/decisions", async (req, res) => {
  const { listDecisions } = await import("../product/decisions.js");
  const status = ["pending", "approved", "skipped"].includes(String(req.query.status)) ? String(req.query.status) as "pending" : undefined;
  res.json({ decisions: listDecisions(status) });
});

apiRouter.post("/decisions/:id", async (req, res) => {
  const { decide } = await import("../product/decisions.js");
  const action = req.body?.action;
  if (action !== "approve" && action !== "skip") return res.status(400).json({ error: "action must be approve or skip" });
  const r = await decide(req.params.id, action);
  res.status(r.ok ? 200 : r.message === "No such decision" ? 404 : 500).json(r);
});

apiRouter.post("/product/run", async (_req, res) => {
  const { runProductLoop } = await import("../product/loop.js");
  sqlite.prepare("DELETE FROM system_config WHERE key IN ('product_analyst_at', 'product_routing_at', 'product_pm_at')").run();
  try { res.json(await runProductLoop()); } catch (e) { res.status(500).json({ error: (e as Error).message }); }
});

apiRouter.get("/report/monthly", async (_req, res) => {
  const { monthlyReportText } = await import("../product/loop.js");
  res.json({ text: monthlyReportText() });
});

// ---------- Integrations (your own data) ----------

apiRouter.get("/integrations", async (_req, res) => {
  const { healthConfigured, habitLinks, HEALTH_METRICS } = await import("../integrations/health.js");
  res.json({
    appleHealth: { configured: healthConfigured(), links: habitLinks(), metrics: HEALTH_METRICS },
    financeMf: { configured: false, note: "finance-mf keeps its data encrypted in your browser (cloud mode) or behind a password session, so a server cannot read it. Open it directly." },
  });
});

apiRouter.put("/integrations/health/links", async (req, res) => {
  try { const { setHabitLinks } = await import("../integrations/health.js"); res.json({ links: setHabitLinks(req.body?.links) }); }
  catch (e) { res.status(400).json({ error: (e as Error).message }); }
});

apiRouter.post("/integrations/health/sync", async (_req, res) => {
  const { healthConfigured, autofillHabits, clearHealthCache } = await import("../integrations/health.js");
  if (!healthConfigured()) return res.status(400).json({ error: "Set APPLE_HEALTH_URL and APPLE_HEALTH_TOKEN on the server first." });
  clearHealthCache();
  try { res.json({ checkedIn: await autofillHabits() }); } catch (e) { res.status(502).json({ error: (e as Error).message }); }
});

/**
 * For an external cron (the Cloudflare Worker in cloudflare/scheduler-tick, a
 * GitHub Action, …) on hosts that sleep. Idempotent per slot: extra calls in
 * the same slot do nothing. A skip or duplicate is answered straight away; an
 * iteration that starts keeps running here and the call returns 202, so the
 * caller never waits the 20 minutes an iteration can take.
 */
apiRouter.post("/scheduler/tick", async (_req, res) => {
  const run = runIteration("external");
  // After the slot is decided: nightly evals start themselves when it is time and the budget allows.
  void run.finally(() => import("../core/hourly.js").then((m) => m.runHourlyJobs()).catch(() => undefined)).catch(() => undefined);
  const early = await Promise.race([
    run.then((outcome) => ({ outcome }), (e: Error) => ({ error: e.message })),
    new Promise<null>((r) => setTimeout(() => r(null), 3_000)),
  ]);
  if (early && "outcome" in early) return res.json(early.outcome);
  if (early && "error" in early) return res.status(500).json({ error: early.error });
  run.catch((e) => log.error({ error: (e as Error).message }, "Externally triggered iteration failed"));
  res.status(202).json({ status: "started", message: "An iteration is running. Follow it in the dashboard or GET /api/scheduler." });
});

// ---------- Mission Control (src/notify/mission.ts) ----------
/** What shipped, is it live, cost, blocked, next, agent scores. Public, like the other GETs. */
apiRouter.get("/mission-control", async (_req, res) => {
  const { missionControl } = await import("../notify/mission.js");
  const { telegramConfigured } = await import("../notify/telegram.js");
  res.json({ ...missionControl(), notifications: { telegram: telegramConfigured() } });
});
/** The same as plain text: the daily digest. */
apiRouter.get("/digest", async (_req, res) => {
  const { digestText } = await import("../notify/mission.js");
  res.type("text").send(digestText());
});
/** Send the digest to Telegram now (admin), to check the setup. */
apiRouter.post("/digest/send", async (_req, res) => {
  const { sendTelegram, telegramConfigured } = await import("../notify/telegram.js");
  if (!telegramConfigured()) return res.status(400).json({ error: "Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID on the server first" });
  const { digestText } = await import("../notify/mission.js");
  res.json({ sent: await sendTelegram(digestText()) });
});

// ---------- Evals (src/evals, docs/EVALS.md) ----------
/** Accuracy per agent and per served model: public, like the other GETs. */
apiRouter.get("/evals/scorecard", async (req, res) => {
  const { scorecard } = await import("../evals/runner.js");
  const { evalSettings, nightlyBlocker } = await import("../evals/nightly.js");
  res.json({ ...scorecard(Math.min(Math.max(Number(req.query.days) || 30, 1), 365)), settings: evalSettings(), nextRun: nightlyBlocker() ?? "due now" });
});
apiRouter.get("/evals/runs", async (_req, res) => {
  res.json(sqlite.prepare("SELECT * FROM eval_runs ORDER BY started_at DESC LIMIT 30").all());
});
apiRouter.get("/evals/runs/:id", async (req, res) => {
  const run = sqlite.prepare("SELECT * FROM eval_runs WHERE id = ?").get(req.params.id);
  if (!run) return res.status(404).json({ error: "No such eval run" });
  res.json({ run, results: sqlite.prepare("SELECT case_id, agent, kind, passed, detail, model, duration_ms, error FROM eval_results WHERE run_id = ? ORDER BY created_at").all(req.params.id) });
});
/** Start a run now (admin): {maxCases?, agents?, ids?}. Returns at once; follow GET /evals/runs. */
apiRouter.post("/evals/run", async (req, res) => {
  const { runEvals } = await import("../evals/runner.js");
  const b = (req.body ?? {}) as { maxCases?: number; agents?: string[]; ids?: string[] };
  const p = runEvals({ trigger: "manual", maxCases: Math.min(Math.max(Number(b.maxCases) || 6, 1), 40), agents: b.agents as never, ids: b.ids });
  p.catch((e) => log.error({ error: (e as Error).message }, "Manual eval run failed"));
  res.status(202).json({ status: "started" });
});
apiRouter.get("/evals/transcripts", async (req, res) => {
  const { listTranscripts } = await import("../evals/replay.js");
  res.json(listTranscripts(Number(req.query.limit) || 30));
});
/** Re-run a recorded judgement call, optionally on another free model (admin): {model?}. */
apiRouter.post("/evals/replay/:callId", async (req, res) => {
  const { replayCall } = await import("../evals/replay.js");
  try { res.json(await replayCall(req.params.callId, String((req.body ?? {}).model ?? ""))); }
  catch (e) { res.status(400).json({ error: (e as Error).message }); }
});

// ---------- Iterations ----------
/** Reasons a manual run can't start right now (no LLM calls are made to find out). */
function manualRunBlocker(): string | null {
  if (holdForDeploy()) return "A deploy is in progress; runs resume after it";
  if (getRunning() || lockStatus(ITERATION_LOCK).held) return "An iteration is already running";
  const spend = canSpend();
  if (!spend.ok) return `${spend.reason}${spend.until ? ` (until ${new Date(spend.until).toUTCString()})` : ""}`;
  return null;
}

function startManualRun() {
  setImmediate(() => {
    runIteration("manual").catch((e) => log.error({ error: (e as Error).message }, "Manual iteration failed"));
  });
}

apiRouter.post("/iterations/run-now", (_req, res) => {
  const blocker = manualRunBlocker();
  if (blocker) return res.status(409).json({ error: blocker });
  res.json({ ok: true, message: "Iteration started" });
  startManualRun();
});

apiRouter.post("/iterations/:id/cancel", (req, res) => {
  const ok = cancelCycle(req.params.id);
  if (!ok) return res.status(404).json({ error: "That cycle is not running in this process" });
  res.json({ ok: true, message: "Cancel requested; the cycle stops at its next step" });
});

// ---------- LLM budget ----------
apiRouter.get("/budget", (_req, res) => { res.json(budgetStatus()); });

apiRouter.get("/budget/calls", (req, res) => {
  res.json(recentCalls(parseInt(String(req.query.limit || "50"), 10) || 50));
});

apiRouter.get("/llm/models", async (_req, res) => {
  const { gatewayTaskModels, DEFAULT_GATEWAY_TASK_MODELS } = await import("../llm/router.js");
  res.json({ models: gatewayTaskModels(), defaults: DEFAULT_GATEWAY_TASK_MODELS });
});

apiRouter.put("/llm/models", async (req, res) => {
  const { setGatewayTaskModels } = await import("../llm/router.js");
  try { res.json({ ok: true, models: setGatewayTaskModels((req.body || {}) as Record<string, unknown>) }); } catch (e) { res.status(400).json({ error: (e as Error).message }); }
});

apiRouter.put("/budget/policy", (req, res) => {
  try { res.json({ ok: true, policy: setPolicy((req.body || {}) as Partial<BudgetPolicy>) }); } catch (e) { res.status(400).json({ error: (e as Error).message }); }
});

/** Kill switch: refuse all LLM calls for the given hours (default 24). */
apiRouter.post("/budget/breaker/open", (req, res) => {
  const hours = Math.min(Math.max(Number(req.body?.hours) || 24, 0.25), 24 * 30);
  openBreaker("Opened by the operator", new Date(Date.now() + hours * 3600_000).toISOString());
  res.json({ ok: true, breaker: budgetStatus().breaker });
});

apiRouter.post("/budget/breaker/close", (_req, res) => {
  clearQuotaPause();
  closeBreaker("closed by the operator");
  res.json({ ok: true, breaker: budgetStatus().breaker });
});

apiRouter.get("/deploy/status", async (_req, res) => {
  await checkForUpdates();
  res.json(deployGateStatus());
});

// Deploy waiting code now. Mid-cycle this interrupts the cycle (its idea is re-queued).
apiRouter.post("/deploy/now", async (_req, res) => {
  const s = deployGateStatus();
  if (!s.hookConfigured) return res.status(400).json({ error: "No deploy hook configured. Add RENDER_DEPLOY_HOOK_URL in Render." });
  const ok = await triggerDeploy(getRunning() ? "manual, mid-cycle" : "manual");
  if (!ok) return res.status(500).json({ error: deployGateStatus().lastError || "Deploy hook failed" });
  res.json({ ok: true, message: "Deploy started. The app restarts in a few minutes." });
});

apiRouter.post("/evolve", async (_req, res) => {
  const blocker = manualRunBlocker();
  if (blocker) return res.status(409).json({ error: blocker });
  res.json({ ok: true, message: "Evolution cycle triggered" });
  startManualRun();
});

// Steered evolution: put the idea at the front of the queue and build it as soon as possible
apiRouter.post("/evolve/steer", async (req, res) => {
  const { title, description } = req.body || {};
  if (!title || typeof title !== "string") return res.status(400).json({ error: "title is required" });
  const idea = await submitIdea({ title, description, top: true });
  const running = getRunning();
  res.json({ ok: true, idea, message: running ? `Queued first: "${idea.title}". It starts when the current cycle ends.` : `Analysing "${idea.title}", then building it` });
  if (!running && !manualRunBlocker()) startManualRun();
});

// ---------- Idea queue ----------
apiRouter.get("/ideas/board", async (_req, res) => {
  try { res.json(await getBoard()); } catch (e) { res.status(500).json({ error: (e as Error).message }); }
});

apiRouter.get("/ideas/autoplan", async (_req, res) => { res.json(await getAutoplan()); });
apiRouter.post("/ideas/autoplan", async (req, res) => {
  const { enabled, depth } = req.body || {};
  await setAutoplan({ enabled: typeof enabled === "boolean" ? enabled : undefined, depth: Number.isFinite(Number(depth)) && depth !== undefined ? Number(depth) : undefined });
  res.json({ ok: true, ...(await getAutoplan()) });
});

apiRouter.get("/ideas/next", async (_req, res) => {
  const next = await peekNext();
  res.json({ next, brief: next ? ideaBrief(next) : null, mode: getOperatingMode() });
});

apiRouter.post("/ideas", async (req, res) => {
  const { title, description, top } = req.body || {};
  if (!title || typeof title !== "string" || !title.trim()) return res.status(400).json({ error: "title is required" });
  // A person may still add something similar to past work (they decide), but is told about it.
  const duplicateOf = await findDuplicate(title);
  const idea = await submitIdea({ title, description, top: !!top });
  res.json({ ok: true, idea, duplicateOf });
});

apiRouter.get("/ideas/:id", async (req, res) => {
  const idea = await getIdea(req.params.id);
  if (!idea) return res.status(404).json({ error: "Idea not found" });
  res.json(idea);
});

apiRouter.patch("/ideas/:id", async (req, res) => {
  const { title, description } = req.body || {};
  if (!title) return res.status(400).json({ error: "title is required" });
  await editIdea(req.params.id, title, description || "");
  res.json({ ok: true });
});

apiRouter.post("/ideas/:id/queue", async (req, res) => {
  await queueIdea(req.params.id, !!req.body?.top);
  res.json({ ok: true });
});

apiRouter.post("/ideas/:id/dismiss", async (req, res) => {
  await dismissIdea(req.params.id);
  res.json({ ok: true });
});

apiRouter.post("/ideas/:id/move", async (req, res) => {
  const dir = req.body?.dir;
  if (!["up", "down", "top"].includes(dir)) return res.status(400).json({ error: "dir must be up, down or top" });
  await moveIdea(req.params.id, dir);
  res.json({ ok: true });
});

apiRouter.post("/ideas/:id/reanalyse", async (req, res) => {
  res.json({ ok: true });
  setImmediate(() => { analyseIdea(req.params.id).catch(() => {}); });
});

apiRouter.get("/idea-bank", async (_req, res) => {
  const ideas = await db.select().from(schema.ideas)
    .orderBy(desc(schema.ideas.createdAt))
    .limit(50);
  res.json(ideas);
});

// The hard-coded idea library is gone: new work comes from people, the roadmap
// file, or the strategist refilling an empty backlog (at most once a day).
apiRouter.post("/idea-bank/generate", (_req, res) => {
  res.status(410).json({ error: "The built-in idea library was removed. Add an idea, or let the strategist refill an empty backlog.", generated: 0 });
});

// Kept for the existing dashboard: "loop" now means the scheduler. There is no
// back-to-back loop any more; enabling runs one iteration per slot (hourly).
apiRouter.post("/loop/start", (_req, res) => {
  const s = setSchedulerSettings({ enabled: true });
  res.json({ ok: true, message: `Scheduler enabled — one iteration every ${s.intervalMinutes} minutes` });
});

apiRouter.post("/loop/stop", (_req, res) => {
  setSchedulerSettings({ enabled: false });
  res.json({ ok: true, message: "Scheduler disabled — no iterations will run" });
});

apiRouter.get("/loop/status", (_req, res) => {
  const sched = schedulerStatus();
  res.json({ active: sched.enabled, intervalMinutes: sched.intervalMinutes, nextRunAt: sched.nextRunAt, ...getWorkerStatus() });
});

function modeResponse() {
  return { mode: getOperatingMode(), modes: OPERATING_MODES.map((m) => ({ id: m, ...MODE_INFO[m], kinds: kindsFor(m) })) };
}
apiRouter.get("/mode", (_req, res) => { res.json(modeResponse()); });
apiRouter.get("/evolution-mode", (_req, res) => { res.json(modeResponse()); });

function changeMode(req: Request, res: Response) {
  const mode = normaliseMode((req.body || {}).mode);
  if (!mode) return res.status(400).json({ error: `Invalid mode. Valid: ${OPERATING_MODES.join(", ")}` });
  setOperatingMode(mode);
  log.info({ mode }, "Operating mode changed");
  res.json({ ok: true, ...modeResponse() });
}
apiRouter.put("/mode", changeMode);
// Old name, kept for compatibility. Old values (features, quality, …) are mapped.
apiRouter.post("/evolution-mode", changeMode);

// DB backup state (uploads are coalesced and compressed; see db/persist.ts).
apiRouter.get("/backup", (_req, res) => { res.json(backupStatus()); });

// ---------- Iteration history ----------
apiRouter.get("/iterations", async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 200);
  const rows = sqlite.prepare(
    `SELECT c.id, c.cycle_number AS cycleNumber, c.status, c.phase, c.selected_improvement AS improvement, c.error_message AS error,
            c.started_at AS startedAt, c.completed_at AS completedAt,
            (SELECT count(*) FROM llm_calls l WHERE l.iteration_id = c.id AND l.status IN ('ok','error','pending')) AS llmRequests,
            (SELECT coalesce(sum(l.input_tokens + l.output_tokens), 0) FROM llm_calls l WHERE l.iteration_id = c.id AND l.status IN ('ok','error','pending')) AS tokens
       FROM evolution_cycles c ORDER BY c.created_at DESC LIMIT ?`,
  ).all(limit);
  res.json(rows);
});

apiRouter.get("/iterations/:id", async (req, res) => {
  const [cycle] = await db.select().from(schema.evolutionCycles).where(eq(schema.evolutionCycles.id, req.params.id));
  if (!cycle) return res.status(404).json({ error: "Not found" });
  const calls = sqlite.prepare("SELECT id, agent, model, attempt, status, http_status, input_tokens, output_tokens, duration_ms, error, created_at FROM llm_calls WHERE iteration_id = ? ORDER BY created_at").all(cycle.id);
  res.json({ cycle, steps: getSteps(cycle.id), llmCalls: calls });
});

apiRouter.get("/commits", async (_req, res) => {
  const commits = await db.select().from(schema.commits).orderBy(desc(schema.commits.createdAt)).limit(50);
  res.json(commits);
});

apiRouter.get("/deployments", async (_req, res) => {
  const deployments = await db.select().from(schema.deployments).orderBy(desc(schema.deployments.createdAt)).limit(50);
  res.json(deployments);
});

apiRouter.get("/roadmap", (_req, res) => {
  try {
    const result = evaluateRoadmap(config.app.dir);
    res.json({
      currentStage: {
        id: result.currentStage.id,
        name: result.currentStage.name,
        description: result.currentStage.description,
        goals: result.currentStage.goals,
      },
      stages: result.stageStatuses.map((ss) => ({
        id: ss.stage.id,
        name: ss.stage.name,
        description: ss.stage.description,
        percentComplete: ss.percentComplete,
        isComplete: ss.isComplete,
        gates: ss.gateResults.map((g) => ({
          id: g.gate.id,
          description: g.gate.description,
          passed: g.passed,
        })),
      })),
      overallProgress: result.overallProgress,
    });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

apiRouter.post("/snapshots/capture", async (_req, res) => {
  try {
    const projects = await db.select().from(schema.projects).limit(1);
    if (!projects.length) return res.status(404).json({ error: "No project" });
    const proj = projects[0];

    const { readdirSync, readFileSync, statSync } = await import("fs");
    const { resolve, relative } = await import("path");
    const { nanoid } = await import("nanoid");

    const SKIP = new Set(["node_modules", ".git", "dist", "build", ".next", ".cache"]);
    const MAX_SIZE = 100_000;
    function collect(dir: string, base: string): { path: string; content: string }[] {
      const results: { path: string; content: string }[] = [];
      try {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (SKIP.has(entry.name) || entry.name.startsWith(".")) continue;
          const full = resolve(dir, entry.name);
          if (entry.isDirectory()) results.push(...collect(full, base));
          else {
            try {
              if (statSync(full).size > MAX_SIZE) continue;
              results.push({ path: relative(base, full), content: readFileSync(full, "utf-8") });
            } catch {}
          }
        }
      } catch {}
      return results;
    }

    const files = collect(proj.appDir, proj.appDir);
    const now = new Date().toISOString();
    const version = proj.currentVersion || "0.0.0";

    saveSnapshot("baseline-" + version, version, files, now);
    res.json({ ok: true, files: files.length, version });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

apiRouter.get("/snapshots", (_req, res) => {
  res.json(snapshotVersions());
});

apiRouter.get("/snapshots/:cycleId", (req, res) => {
  const files = snapshotFiles(req.params.cycleId);
  if (!files.length) return res.status(404).json({ error: "No snapshot found" });
  res.json(files);
});

apiRouter.get("/snapshots/:cycleId/preview", (req, res) => {
  const file = snapshotFile(req.params.cycleId, "index.html");
  if (!file) return res.status(404).type("html").send("<html><body style='background:#0a0a0a;color:#888;display:flex;align-items:center;justify-content:center;height:100vh;font-family:system-ui'><p>No preview available for this version.</p></body></html>");
  res.type("html").send(file.content);
});

apiRouter.get("/snapshots/:cycleId/:filePath", (req, res) => {
  const file = snapshotFile(req.params.cycleId, req.params.filePath);
  if (!file) return res.status(404).json({ error: "File not found in snapshot" });
  res.json(file);
});
