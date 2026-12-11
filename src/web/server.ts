import express from "express";
import cors from "cors";
import compression from "compression";
import { config } from "../core/config.js";
import { childLogger } from "../core/logger.js";
import { apiRouter } from "../api/routes.js";
import { requireAdminForMutations } from "./auth.js";
import { backupAfterChanges } from "../db/persist.js";
import { resolve } from "path";
import { readFileSync, existsSync } from "fs";
import { sql } from "drizzle-orm";
import { childAppProxy, bootChildApp } from "../deploy/child-app.js";
import { ownerGate, ownerRouter } from "./owner.js";
import { usageTracker } from "../product/usage.js";

const log = childLogger("server");
const app = express();
app.set("trust proxy", 1); // Render terminates TLS in front of us

// Gzip compression — biggest single perf win, shrinks 60KB HTML to ~10KB
app.use(compression());
// Same-origin only unless EVOLVE_CORS_ORIGINS lists other origins.
const corsOrigins = config.security.corsOrigins.split(",").map((o) => o.trim()).filter(Boolean);
if (corsOrigins.length) app.use(cors({ origin: corsOrigins }));
// The child app's own server handles /app/* (its pages and its /api/*) when it is
// running; before the body parser so request bodies stream through untouched.
// The app holds personal data: owner only (src/web/owner.ts).
app.use("/app", ownerGate);
app.use("/app", usageTracker);
app.use("/app", childAppProxy);
app.use("/auth", ownerRouter());
// Your own data for the app's pages (owner only; never sent to an LLM).
app.get("/integrations/health/summary", ownerGate, async (_req, res) => {
  try { const { healthSummary } = await import("../integrations/health.js"); res.setHeader("Cache-Control", "no-store"); res.json(await healthSummary()); }
  catch (e) { res.status(502).json({ error: `apple-health: ${(e as Error).message}` }); }
});
const loginPath = [resolve(process.cwd(), "src/web/login.html"), resolve(__dirname, "login.html")].find((p) => existsSync(p));
app.get("/login", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!loginPath) return res.status(500).type("text").send("Sign-in page missing");
  res.type("html").send(readFileSync(loginPath, "utf-8"));
});
// One-tap decisions from Telegram: the signed link shows the brief; the buttons POST back.
app.get("/decide/:id", async (req, res) => {
  const D = await import("../product/decisions.js");
  const d = D.getDecision(req.params.id);
  if (!d || !D.validDecisionSig(d.id, req.query.sig)) return res.status(404).type("text").send("Not found");
  res.setHeader("Cache-Control", "no-store");
  res.type("html").send(D.decisionPage(d, String(req.query.sig)));
});
app.post("/decide/:id", express.urlencoded({ extended: false, limit: "4kb" }), async (req, res) => {
  const D = await import("../product/decisions.js");
  const d = D.getDecision(req.params.id);
  const sig = String(req.body?.sig ?? req.query.sig ?? "");
  if (!d || !D.validDecisionSig(d.id, sig)) return res.status(404).type("text").send("Not found");
  const action = req.body?.action === "approve" ? "approve" : "skip";
  const r = await D.decide(d.id, action);
  res.setHeader("Cache-Control", "no-store");
  res.status(r.ok ? 200 : 500).type("html").send(D.decisionPage(r.decision ?? d, sig, r.message));
});
app.use(express.json());

app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  next();
});

app.use("/api", requireAdminForMutations, backupAfterChanges, apiRouter);

/**
 * telegram-router's contract for its combined morning brief: POST /telegram/brief
 * with the admin token as Bearer, answered with {text}. Read-only.
 */
app.post("/telegram/brief", async (req, res) => {
  const expected = config.security.adminToken;
  const got = (req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
  const { timingSafeEqual } = await import("crypto");
  const ok = !!expected && got.length === expected.length && timingSafeEqual(Buffer.from(got), Buffer.from(expected));
  if (!ok) return res.status(401).json({ error: "Bearer admin token required" });
  const { digestText } = await import("../notify/mission.js");
  res.json({ text: digestText() });
});

app.get("/health", (_req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

// Serve the evolving child app under /app with cache headers
app.use("/app", express.static(config.app.dir, { maxAge: "5m", etag: true }));
app.get("/app", (_req, res) => {
  const indexPath = resolve(config.app.dir, "index.html");
  if (existsSync(indexPath)) {
    res.type("html").send(readFileSync(indexPath, "utf-8"));
  } else {
    res.type("html").send("<html><body style='background:#0a0a0a;color:#888;display:flex;align-items:center;justify-content:center;height:100vh;font-family:system-ui'><p>Child app not built yet. Run an evolution cycle first.</p></body></html>");
  }
});

// Anything under /app the child and its static files don't have is a 404, never the dashboard.
app.use("/app", (_req, res) => { res.status(404).type("text").send("Not found"); });

// Dashboard is a static file; read it once and cache it in memory.
const dashboardPath = [resolve(process.cwd(), "src/web/dashboard.html"), resolve(__dirname, "dashboard.html")].find((p) => existsSync(p));
let dashboardCache: string | null = null;
app.get("*", (_req, res) => {
  if (!dashboardCache) {
    dashboardCache = dashboardPath ? readFileSync(dashboardPath, "utf-8") : "<!doctype html><title>Project Evolve</title><p>Dashboard file missing.</p>";
  }
  res.setHeader("Cache-Control", "no-cache");
  res.type("html").send(dashboardCache);
});

app.listen(config.server.port, () => {
  import("../db/persist.js").then(({ backupOnShutdown }) => backupOnShutdown()).catch(() => {});
  import("../deploy/update-gate.js").then(({ startUpdateGate }) => startUpdateGate()).catch(() => {});
  if (process.env.EVOLVE_CHILD_SERVER !== "false") {
    void bootChildApp(config.app.dir).then(async (r) => {
      log.info({ ok: r.ok }, r.log);
      // Boot builds the current source, so whatever delivery was waiting to deploy is live now.
      if (r.ok) { const { sqlite } = await import("../db/index.js"); sqlite.prepare("DELETE FROM system_config WHERE key = 'delivery_deploy_pending'").run(); }
    }).catch((e) => log.warn({ error: (e as Error).message }, "Child app did not start"));
  }
  log.info("Control Room running at http://localhost:%d", config.server.port);
  void boot().catch((e) => log.error({ error: (e as Error).message }, "Boot sequence failed"));
});

async function boot() {
  // One-time (idempotent) shrink of the DB: snapshot copies → shared blobs.
  try {
    const { compactSnapshots } = await import("../db/snapshots.js");
    const r = compactSnapshots();
    if (r.moved) {
      log.info({ moved: r.moved, beforeMB: +(r.bytesBefore / 1e6).toFixed(1), afterMB: +(r.bytesAfter / 1e6).toFixed(1) }, "Compacted version snapshots");
      const { scheduleBackup } = await import("../db/persist.js");
      scheduleBackup(60_000, "after compacting snapshots");
    }
  } catch (e) { log.warn({ error: (e as Error).message }, "Snapshot compaction failed"); }

  const { lockStatus, ITERATION_LOCK } = await import("../core/lock.js");
  const { recoverAbandonedRuns, startScheduler } = await import("../core/scheduler.js");

  // Clean up cycles left "running" by a previous process, but only when no
  // live process holds the iteration lock (another instance may be mid-cycle).
  if (!lockStatus(ITERATION_LOCK).held) {
    try {
      const { db, schema } = await import("../db/index.js");
      const { eq } = await import("drizzle-orm");
      await db.update(schema.evolutionCycles)
        .set({ status: "failed", phase: "failed", completedAt: new Date().toISOString(), errorMessage: "Orphaned by redeploy", lessonsLearned: "Cycle was interrupted by a server restart" } as never)
        .where(eq(schema.evolutionCycles.status, "running"));
      const abandoned = recoverAbandonedRuns();
      const { recoverOpenSteps } = await import("../core/steps.js");
      recoverOpenSteps();
      // Feature delivery: close iterations a dead process left mid-flight and
      // schedule an immediate resume of their milestone (attempts are kept).
      const { recoverDelivery } = await import("../delivery/engine.js");
      const resumed = recoverDelivery();
      if (resumed) log.info({ resumed }, "Interrupted delivery iterations will resume on the next tick");
      log.info({ abandonedRuns: abandoned }, "Cleaned up orphaned running cycles");
    } catch (e) { log.warn({ error: (e as Error).message }, "Failed to clean up orphaned cycles"); }
  } else {
    log.warn({ lock: lockStatus(ITERATION_LOCK) }, "Another process holds the iteration lock — leaving its cycle alone");
  }

  try {
    // Restore an AI-quota pause saved before a restart, and record the boot
    // (count + time) so unexpected restarts show up in Configuration.
    const { loadQuotaPause } = await import("../llm/quota.js");
    await loadQuotaPause();
    const { db: bootDb, schema: bootSchema } = await import("../db/index.js");
    const nowIso = new Date().toISOString();
    await bootDb.insert(bootSchema.systemConfig).values({ key: "boot_count", value: "1", updatedAt: nowIso })
      .onConflictDoUpdate({ target: bootSchema.systemConfig.key, set: { value: sql`cast(${bootSchema.systemConfig.value} as integer) + 1`, updatedAt: nowIso } });
    await bootDb.insert(bootSchema.systemConfig).values({ key: "last_boot_at", value: nowIso, updatedAt: nowIso })
      .onConflictDoUpdate({ target: bootSchema.systemConfig.key, set: { value: nowIso, updatedAt: nowIso } });
    const { recoverInterrupted, importRoadmap, reopenUnverifiedShipped } = await import("../core/idea-queue.js");
    await recoverInterrupted();
    await reopenUnverifiedShipped();
    await importRoadmap();
    // Fold the idea backlog into features (idempotent; ideas are never deleted).
    const { restructureBacklog, unblockAfterBrowserGate } = await import("../delivery/backlog.js");
    const unblocked = unblockAfterBrowserGate();
    if (unblocked.length) {
      log.info({ unblocked }, "Unblocked features blocked before the browser gate; they retry under the new checks");
      const { scheduleBackup } = await import("../db/persist.js");
      scheduleBackup(5_000, "after unblocking features");
    }
    const r = restructureBacklog();
    const { queueProductFoundations } = await import("../delivery/backlog.js");
    const queued = queueProductFoundations();
    if (queued.length) {
      log.info({ queued }, "Queued the design system and Today home screen ahead of other features");
      const { scheduleBackup } = await import("../db/persist.js");
      scheduleBackup(5_000, "after queueing product foundations");
    }
    const { queueYearPlanFeatures } = await import("../delivery/backlog.js");
    const reranked = queueYearPlanFeatures();
    if (reranked.length) {
      log.info({ reranked }, "Re-ranked the roadmap for the year plan (money, offline, calendar, health, what's new)");
      const { scheduleBackup } = await import("../db/persist.js");
      scheduleBackup(5_000, "after re-ranking the roadmap");
    }
    if (r.featuresCreated || r.ideasLinked) {
      log.info(r, "Backlog restructured into features");
      const { scheduleBackup } = await import("../db/persist.js");
      scheduleBackup(60_000, "after restructuring the backlog");
    }
  } catch (e) { log.warn({ error: (e as Error).message }, "Failed to recover idea queue"); }

  // No loop is started on boot any more. The scheduler runs one iteration per
  // slot, and only once an operator has enabled it.
  try {
    const { applyCadence } = await import("../core/cadence.js");
    const cadence = applyCadence();
    if (cadence) { log.info({ cadence }, "Delivery cadence updated"); const { scheduleBackup } = await import("../db/persist.js"); scheduleBackup(5_000, "after the cadence change"); }
  } catch (e) { log.warn({ error: (e as Error).message }, "Cadence update failed"); }
  const { ensureProjectAndRunCycle } = await import("../api/routes.js");
  const { holdForDeploy } = await import("../deploy/update-gate.js");
  startScheduler(() => ensureProjectAndRunCycle(), { holdForDeploy });
}
