/**
 * Idea queue: user-submitted and promoted system ideas that upcoming cycles
 * build in order, ahead of the strategist's own picks.
 *
 * Lifecycle:
 *   user idea   → evaluating → queued → building → shipped | blocked
 *   system idea → proposed → (user promotes / auto-plan) queued → building → …
 *   any open idea → dismissed
 *
 * Phase 2 rules:
 *   - Selection is deterministic: the first queued item, in queue order, that
 *     the current operating mode allows (core/modes.ts). No LLM involved.
 *   - The backlog contract (user problem, expected outcome, acceptance
 *     criteria, test plan) must be complete before anything is built. The
 *     iteration's plan step fills it in when it is missing.
 *   - Two failed attempts block an item until a person re-queues it.
 *   - Shipped, dismissed and blocked titles are never proposed again.
 */
import { db, schema } from "../db/index.js";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { existsSync, readFileSync } from "fs";
import { resolve } from "path";
import { chatForTask } from "../llm/router.js";
import { childLogger } from "./logger.js";
import { sqlite } from "../db/index.js";
import { getOperatingMode, eligibleInMode, kindOf, normaliseKind, kindsFor } from "./modes.js";
import { scheduleBackup } from "../db/persist.js";

const log = childLogger("idea-queue");

export type IdeaRow = typeof schema.ideas.$inferSelect;

export interface IdeaAnalysis {
  summary: string;
  spec: string[];
  acceptance: string[];
  risks: string[];
  verdict: "build" | "rework" | "reject";
  verdictReason: string;
  model?: string;
  fallback?: boolean;
  remaining?: string[];
  // Backlog contract (Phase 2)
  userProblem?: string;
  expectedOutcome?: string;
  testPlan?: string[];
  definitionOfDone?: string;
}

type ContractSource = { userProblem?: unknown; expectedOutcome?: unknown; testPlan?: unknown; definitionOfDone?: unknown; acceptance?: unknown; acceptanceCriteria?: unknown };

/** Pull the contract fields out of any model reply / plan. */
export function contractFrom(src: ContractSource): Pick<IdeaAnalysis, "userProblem" | "expectedOutcome" | "testPlan" | "definitionOfDone"> {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 600) : undefined);
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String).map((x) => x.trim()).filter(Boolean).slice(0, 10) : undefined);
  return {
    userProblem: str(src.userProblem),
    expectedOutcome: str(src.expectedOutcome),
    testPlan: list(src.testPlan),
    definitionOfDone: str(src.definitionOfDone),
  };
}

/** What is still missing from an item's contract (empty = complete). */
export function contractGaps(a: IdeaAnalysis | null | undefined): string[] {
  const gaps: string[] = [];
  if (!a?.userProblem) gaps.push("user problem");
  if (!a?.expectedOutcome) gaps.push("expected outcome");
  if (!a?.acceptance?.length) gaps.push("acceptance criteria");
  if (!a?.testPlan?.length) gaps.push("test plan");
  return gaps;
}

/** Complete contract plus implementation steps: buildable without a planning call. */
export function isBriefComplete(a: IdeaAnalysis | null | undefined): boolean {
  return !!a && contractGaps(a).length === 0 && (a.spec?.length ?? 0) > 0;
}

const OPEN_STATUSES = ["evaluating", "queued", "building"];
/** Never proposed or auto-planned again (a person can still re-queue them). */
const CLOSED_STATUSES = ["shipped", "dismissed", "blocked"];

function nowIso() { return new Date().toISOString(); }

async function projectId(): Promise<string> {
  const rows = await db.select({ id: schema.projects.id }).from(schema.projects).limit(1);
  if (rows.length) return rows[0].id;
  const id = nanoid();
  const now = nowIso();
  await db.insert(schema.projects).values({
    id, name: "Evolving App", description: "An application that improves itself autonomously",
    appDir: process.env.APP_DIR || "./app", identity: "A modern web application that continuously evolves",
    createdAt: now, updatedAt: now,
  });
  return id;
}

export const AUTO_PREFIX = "Auto-planned by AI";
const isAuto = (i: { reason?: string | null; status?: string | null }) => !!i.reason?.startsWith(AUTO_PREFIX);

/**
 * Rank for a newly queued idea. "top" goes first; otherwise it goes after the
 * ideas people queued by hand but ahead of the AI's auto-planned ones.
 */
async function nextRank(top = false, append = false): Promise<number> {
  const open = await db.select({ rank: schema.ideas.queueRank, reason: schema.ideas.reason, status: schema.ideas.status })
    .from(schema.ideas)
    .where(inArray(schema.ideas.status, OPEN_STATUSES))
    .orderBy(asc(schema.ideas.queueRank));
  const ranks = open.map((o) => o.rank ?? 0);
  if (top) return (ranks.length ? Math.min(...ranks) : 1) - 1;
  if (!append) {
    const firstAuto = open.findIndex((o) => o.status === "queued" && isAuto(o));
    if (firstAuto >= 0) {
      const autoRank = open[firstAuto].rank ?? 0;
      const prev = firstAuto > 0 ? open[firstAuto - 1].rank ?? autoRank - 1 : autoRank - 1;
      return (prev + autoRank) / 2;
    }
  }
  return (ranks.length ? Math.max(...ranks) : 0) + 1;
}

// ---------- Auto-planning ----------
export interface AutoplanSettings { enabled: boolean; depth: number }

export async function getAutoplan(): Promise<AutoplanSettings> {
  const rows = await db.select().from(schema.systemConfig)
    .where(inArray(schema.systemConfig.key, ["idea_autoplan", "idea_autoplan_depth"]));
  const m = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const depth = Math.min(10, Math.max(1, parseInt(m.idea_autoplan_depth || "3", 10) || 3));
  return { enabled: m.idea_autoplan !== "off", depth };
}

export async function setAutoplan(next: Partial<AutoplanSettings>) {
  const now = nowIso();
  const put = (key: string, value: string) => db.insert(schema.systemConfig).values({ key, value, updatedAt: now })
    .onConflictDoUpdate({ target: schema.systemConfig.key, set: { value, updatedAt: now } });
  if (next.enabled !== undefined) await put("idea_autoplan", next.enabled ? "on" : "off");
  scheduleBackup();
  if (next.depth !== undefined) await put("idea_autoplan_depth", String(Math.min(10, Math.max(1, Math.round(next.depth)))));
  if (next.enabled === false) {
    // Turning auto-planning off hands those slots back to the strategist.
    await db.update(schema.ideas).set({ status: "proposed", queueRank: null, updatedAt: now })
      .where(and(eq(schema.ideas.status, "queued"), sql`${schema.ideas.reason} like ${AUTO_PREFIX + "%"}`));
  }
  await autoFill();
}

let filling = false;
/** Keep the queue topped up with the AI's best suggestions so upcoming cycles are always visible. */
export async function autoFill(): Promise<number> {
  if (filling) return 0;
  filling = true;
  try {
    const { enabled, depth } = await getAutoplan();
    if (!enabled) return 0;
    const queued = await db.select({ id: schema.ideas.id }).from(schema.ideas).where(inArray(schema.ideas.status, ["queued", "evaluating"]));
    let need = depth - queued.length;
    if (need <= 0) return 0;
    const picks = (await rankedSuggestions(need)).slice(0, need);
    for (const p of picks) {
      await db.update(schema.ideas).set({
        status: "queued",
        queueRank: await nextRank(false, true),
        reason: `${AUTO_PREFIX} · ${p.reason || "highest-ranked suggestion"}`.slice(0, 500),
        updatedAt: nowIso(),
      }).where(eq(schema.ideas.id, p.id));
      need--;
    }
    if (picks.length) { log.info({ added: picks.map((p) => p.title) }, "Auto-planned upcoming cycles"); scheduleBackup(); }
    return picks.length;
  } finally {
    filling = false;
  }
}

/** True when the AI's suggestion pool is thin or stale and the strategist should propose more. */
export async function suggestionsNeedRefresh(): Promise<boolean> {
  const pool = await rankedSuggestions(60);
  if (pool.length < 8) return true;
  const newest = pool.reduce((m, p) => (p.createdAt > m ? p.createdAt : m), "");
  return Date.now() - new Date(newest).getTime() > 3 * 3600_000;
}

function score(i: { impact?: number | null; confidence?: number | null; strategicValue?: number | null }) {
  return (i.impact ?? 5) * (i.confidence ?? 5) * (i.strategicValue ?? 5);
}

export function parseAnalysis(raw: string | null | undefined): IdeaAnalysis | null {
  if (!raw) return null;
  try { return JSON.parse(raw) as IdeaAnalysis; } catch { return null; }
}

/** Submit a user idea. It is queued right away and analysed in the background. */
export async function submitIdea(input: { title: string; description?: string; top?: boolean }): Promise<IdeaRow> {
  const id = nanoid();
  const now = nowIso();
  await db.insert(schema.ideas).values({
    id,
    projectId: await projectId(),
    cycleId: null,
    title: input.title.trim().slice(0, 200),
    description: (input.description || input.title).trim().slice(0, 4000),
    category: "feature",
    impact: 8, confidence: 7, effort: 5, strategicValue: 8,
    priorityScore: 448,
    status: "evaluating",
    source: "user",
    queueRank: await nextRank(input.top),
    reason: "Submitted from the control room",
    createdAt: now,
    updatedAt: now,
  });
  setImmediate(() => { analyseIdea(id).catch((e) => log.warn({ id, error: (e as Error).message }, "Idea analysis crashed")); });
  scheduleBackup();
  const [row] = await db.select().from(schema.ideas).where(eq(schema.ideas.id, id));
  return row;
}

/** Ask the planner model to think the idea through: refine it, score it, spec it. */
export async function analyseIdea(id: string): Promise<void> {
  const [idea] = await db.select().from(schema.ideas).where(eq(schema.ideas.id, id));
  if (!idea) return;
  await db.update(schema.ideas).set({ status: "evaluating", updatedAt: nowIso() }).where(eq(schema.ideas.id, id));

  const recentlyShipped = await db
    .select({ title: schema.evolutionCycles.selectedImprovement })
    .from(schema.evolutionCycles)
    .where(eq(schema.evolutionCycles.status, "completed"))
    .orderBy(desc(schema.evolutionCycles.cycleNumber))
    .limit(15);

  const prompt = `You are the product lead for a self-evolving single-page web app (vanilla HTML/CSS/JS served by a small Node server).
A human operator submitted this idea for the next evolution cycle:

TITLE: ${idea.title}
DETAILS: ${idea.description}

Recently shipped by the engine (avoid duplicating these):
${recentlyShipped.map((r) => `- ${r.title}`).join("\n") || "- (nothing yet)"}

Think it through and turn it into a buildable brief. Be ambitious but concrete: the builder can create or rewrite several files in one cycle.
Reply with ONLY a JSON object:
{
  "title": "Short imperative title (max 70 chars)",
  "summary": "1-2 sentences on what the user gets and why it matters",
  "spec": ["4-8 concrete implementation steps naming files/UI elements"],
  "acceptance": ["3-5 checks that prove it works"],
  "userProblem": "the problem a user has today that this solves",
  "expectedOutcome": "what a user can do after it ships",
  "testPlan": ["2-5 checks that can be run or verified (automated test, or a concrete manual check)"],
  "definitionOfDone": "one sentence",
  "risks": ["0-3 risks or open questions"],
  "category": "feature|ui|ux|performance|accessibility|testing|architecture|design",
  "kind": "feature|enhancement|reliability|refactor",
  "impact": 1-10, "confidence": 1-10, "effort": 1-10, "strategicValue": 1-10,
  "verdict": "build" | "rework" | "reject",
  "verdictReason": "one sentence"
}`;

  try {
    const res = (await chatForTask("analyse", [{ role: "user", content: prompt }], { jsonMode: true, maxTokens: 2048, timeoutMs: 90_000 })) as {
      data: Record<string, any>; meta: { model: string };
    };
    const d = res.data || {};
    const num = (v: unknown, f: number) => { const n = Number(v); return Number.isFinite(n) ? Math.min(10, Math.max(1, n)) : f; };
    const list = (v: unknown) => (Array.isArray(v) ? v.map(String).filter(Boolean).slice(0, 8) : []);
    const analysis: IdeaAnalysis = {
      summary: String(d.summary || idea.description).slice(0, 600),
      spec: list(d.spec),
      acceptance: list(d.acceptance),
      risks: list(d.risks),
      verdict: ["build", "rework", "reject"].includes(d.verdict) ? d.verdict : "build",
      verdictReason: String(d.verdictReason || "").slice(0, 300),
      model: res.meta?.model,
      ...contractFrom(d),
    };
    const scores = {
      impact: num(d.impact, 7), confidence: num(d.confidence, 7), effort: num(d.effort, 5), strategicValue: num(d.strategicValue, 7),
    };
    const title = typeof d.title === "string" && d.title.trim() ? d.title.trim().slice(0, 120) : idea.title;
    await db.update(schema.ideas).set({
      title,
      category: typeof d.category === "string" ? d.category : idea.category,
      kind: normaliseKind(d.kind) ?? idea.kind ?? null,
      ...scores,
      priorityScore: score(scores),
      analysis: JSON.stringify(analysis),
      status: "queued",
      updatedAt: nowIso(),
    }).where(and(eq(schema.ideas.id, id), eq(schema.ideas.status, "evaluating")));
    log.info({ id, title, verdict: analysis.verdict }, "Idea analysed and queued");
    scheduleBackup();
  } catch (e) {
    // Never lose the user's idea because the model is down: queue it as written.
    const analysis: IdeaAnalysis = {
      summary: idea.description,
      spec: [], acceptance: [], risks: [],
      verdict: "build",
      verdictReason: "Queued as written: the analysis model was unavailable.",
      fallback: true,
    };
    await db.update(schema.ideas).set({ analysis: JSON.stringify(analysis), status: "queued", updatedAt: nowIso() })
      .where(and(eq(schema.ideas.id, id), eq(schema.ideas.status, "evaluating")));
    log.warn({ id, error: (e as Error).message }, "Idea analysis failed — queued as written");
    scheduleBackup();
  }
}

/** Put any open idea (usually a system proposal) into the queue. */
export async function queueIdea(id: string, top = false) {
  await db.update(schema.ideas)
    .set({ status: "queued", queueRank: await nextRank(top), attempts: 0, updatedAt: nowIso() })
    .where(eq(schema.ideas.id, id));
  scheduleBackup();
}

export async function dismissIdea(id: string) {
  await db.update(schema.ideas).set({ status: "dismissed", updatedAt: nowIso() })
    .where(and(eq(schema.ideas.id, id), sql`${schema.ideas.status} != 'building'`));
  scheduleBackup();
}

export async function moveIdea(id: string, dir: "up" | "down" | "top") {
  const queue = await getQueue();
  const idx = queue.findIndex((q) => q.id === id);
  if (idx < 0) return;
  if (dir === "top") { await queueIdea(id, true); return; }
  const swap = dir === "up" ? idx - 1 : idx + 1;
  if (swap < 0 || swap >= queue.length) return;
  const a = queue[idx], b = queue[swap];
  await db.update(schema.ideas).set({ queueRank: b.queueRank }).where(eq(schema.ideas.id, a.id));
  await db.update(schema.ideas).set({ queueRank: a.queueRank }).where(eq(schema.ideas.id, b.id));
  scheduleBackup();
}

export async function editIdea(id: string, title: string, description: string) {
  await db.update(schema.ideas)
    .set({ title: title.trim().slice(0, 200), description: (description || title).trim().slice(0, 4000), analysis: null, status: "evaluating", updatedAt: nowIso() })
    .where(eq(schema.ideas.id, id));
  scheduleBackup();
  setImmediate(() => { analyseIdea(id).catch(() => {}); });
}

/** Ideas waiting to be built, in build order (evaluating ones included so the user sees them). */
export async function getQueue(): Promise<IdeaRow[]> {
  return db.select().from(schema.ideas)
    .where(inArray(schema.ideas.status, ["queued", "evaluating"]))
    .orderBy(asc(schema.ideas.queueRank), asc(schema.ideas.createdAt));
}

/**
 * The idea the next cycle will build, if any: the first queued item, in queue
 * order, that the operating mode allows. Deterministic; ideas still being
 * analysed are skipped.
 */
export async function peekNext(): Promise<IdeaRow | null> {
  const mode = getOperatingMode();
  if (mode === "paused") return null;
  const rows = await db.select().from(schema.ideas)
    .where(eq(schema.ideas.status, "queued"))
    .orderBy(asc(schema.ideas.queueRank), asc(schema.ideas.createdAt));
  return rows.find((r) => eligibleInMode(mode, r)) || null;
}

/**
 * Whether the strategist may refill the backlog now: only when nothing
 * queued is eligible, and at most once per 24 hours (any strategist request
 * in the ledger counts, failed ones included).
 */
export async function refillAllowed(): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (getOperatingMode() === "paused") return { ok: false, reason: "Operating mode is paused" };
  if (await peekNext()) return { ok: false, reason: "The backlog has an eligible item" };
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  const last = sqlite.prepare("SELECT max(created_at) AS at FROM llm_calls WHERE agent = 'strategize' AND status IN ('ok', 'error', 'pending') AND created_at >= ?")
    .get(since) as { at: string | null };
  if (last?.at) {
    const next = new Date(Date.parse(last.at) + 24 * 3600_000).toISOString();
    return { ok: false, reason: `The backlog was already refilled in the last 24 hours (next refill after ${next})` };
  }
  return { ok: true };
}

/** A shipped, dismissed or blocked item with (nearly) the same title, if any. */
export async function findDuplicate(title: string, statuses: string[] = CLOSED_STATUSES): Promise<{ id: string; title: string; status: string } | null> {
  const kw = keywords(title);
  if (!kw.size) return null;
  const rows = await db.select({ id: schema.ideas.id, title: schema.ideas.title, status: schema.ideas.status })
    .from(schema.ideas).where(inArray(schema.ideas.status, statuses));
  const hit = rows.find((r) => norm(r.title) === norm(title) || similar(kw, keywords(r.title)));
  return hit ? { id: hit.id, title: hit.title, status: String(hit.status) } : null;
}

/** Claim the next queued idea for a cycle. Returns a brief the builder can follow. */
export async function claimNext(): Promise<{ id: string; title: string; description: string; category: string } | null> {
  let next = await peekNext();
  // A freshly submitted idea may still be under analysis; give it a moment
  // rather than letting the strategist jump ahead of it.
  for (let i = 0; !next && i < 24; i++) {
    const [pending] = await db.select({ id: schema.ideas.id }).from(schema.ideas).where(eq(schema.ideas.status, "evaluating")).limit(1);
    if (!pending) break;
    await new Promise((r) => setTimeout(r, 5000));
    next = await peekNext();
  }
  if (!next) return null;
  await db.update(schema.ideas).set({ status: "building", updatedAt: nowIso() }).where(eq(schema.ideas.id, next.id));
  return { id: next.id, ...ideaBrief(next) };
}

export function ideaBrief(idea: IdeaRow) {
  const a = parseAnalysis(idea.analysis);
  const parts = [a?.summary || idea.description];
  if (idea.description && a?.summary && a.summary !== idea.description) parts.push(`Operator's request: ${idea.description}`);
  if (a?.userProblem) parts.push(`User problem: ${a.userProblem}`);
  if (a?.expectedOutcome) parts.push(`Expected outcome: ${a.expectedOutcome}`);
  if (a?.spec?.length) parts.push("Implementation steps:\n" + a.spec.map((s, i) => `${i + 1}. ${s}`).join("\n"));
  if (a?.acceptance?.length) parts.push("Done when:\n" + a.acceptance.map((s) => `- ${s}`).join("\n"));
  if (a?.testPlan?.length) parts.push("Test plan:\n" + a.testPlan.map((s) => `- ${s}`).join("\n"));
  const remaining = (a as { remaining?: string[] } | null)?.remaining;
  if (remaining?.length) parts.push("A previous attempt left these parts undone. Finish them first:\n" + remaining.map((s) => `- ${s}`).join("\n"));
  return { title: idea.title, description: parts.join("\n\n"), category: idea.category || "feature" };
}

export async function markIdeaStarted(id: string, cycleId: string) {
  await db.update(schema.ideas).set({ pickedCycleId: cycleId, updatedAt: nowIso() }).where(eq(schema.ideas.id, id));
}

/** Failed attempts before an item is blocked and needs a person to re-queue it. */
export const MAX_IDEA_ATTEMPTS = 2;

/**
 * Record how a cycle went for an idea. Only a cycle that delivered the goal
 * marks it shipped; partial progress or a failure puts it back at the front of
 * the queue with what's missing added to its brief. After MAX_IDEA_ATTEMPTS
 * it is blocked, with the reasons, until a person re-queues it.
 */
export async function finishIdea(id: string, result: { cycleId?: string; status: string; error?: string; goalMet?: boolean; goalGaps?: string[]; quotaPaused?: boolean; timedOut?: boolean }) {
  const [idea] = await db.select().from(schema.ideas).where(eq(schema.ideas.id, id));
  if (!idea) return;
  if (result.quotaPaused) {
    // Not the idea's fault (quota, circuit breaker, daily budget, outage): back to the front, no attempt used.
    await db.update(schema.ideas).set({ status: "queued", queueRank: await nextRank(true), reason: `Waiting for the AI: ${(result.error || "LLM unavailable").slice(0, 300)}`, updatedAt: nowIso() })
      .where(eq(schema.ideas.id, id));
    scheduleBackup();
    return;
  }
  const attempts = (idea.attempts || 0) + 1;
  const delivered = result.status === "completed" && result.goalMet !== false;
  const partial = result.status === "completed" && result.goalMet === false;
  const now = nowIso();

  if (delivered) {
    await db.update(schema.ideas).set({ status: "shipped", attempts, pickedCycleId: result.cycleId || null, reason: "Built and deployed", updatedAt: now })
      .where(eq(schema.ideas.id, id));
  } else if (attempts < MAX_IDEA_ATTEMPTS) {
    const gaps = result.goalGaps?.length ? result.goalGaps : [result.error || `Cycle ${result.status}`];
    const a = parseAnalysis(idea.analysis);
    const analysis = a ? { ...a, remaining: gaps } : null;
    await db.update(schema.ideas).set({
      status: "queued",
      attempts,
      queueRank: await nextRank(true),
      pickedCycleId: result.cycleId || null,
      analysis: analysis ? JSON.stringify(analysis) : idea.analysis,
      reason: `${partial ? "Partly done" : "Attempt failed"} (attempt ${attempts} of ${MAX_IDEA_ATTEMPTS}). Still to do: ${gaps.join("; ")}`.slice(0, 500),
      updatedAt: now,
    }).where(eq(schema.ideas.id, id));
    log.info({ id, attempts, partial }, "Idea not finished — re-queued at the front");
  } else {
    await db.update(schema.ideas).set({
      status: "blocked",
      attempts,
      pickedCycleId: result.cycleId || null,
      reason: `Blocked: ${partial ? "only partly done" : "failed"} after ${attempts} attempts: ${(result.goalGaps?.join("; ") || result.error || result.status)}`.slice(0, 500),
      updatedAt: now,
    }).where(eq(schema.ideas.id, id));
  }
  scheduleBackup();
}

/**
 * Import roadmap/ideas.json: any entry whose key hasn't been imported yet is
 * queued (in file order) with its brief already written, so it skips analysis.
 */
export async function importRoadmap(file = resolve(process.cwd(), "roadmap", "ideas.json")): Promise<number> {
  if (!existsSync(file)) return 0;
  let entries: Array<Record<string, any>> = [];
  try { entries = JSON.parse(readFileSync(file, "utf-8")).ideas || []; } catch (e) {
    log.warn({ error: (e as Error).message }, "roadmap/ideas.json is not valid JSON");
    return 0;
  }
  const [row] = await db.select().from(schema.systemConfig).where(eq(schema.systemConfig.key, "roadmap_imported"));
  const done = new Set<string>(row ? (() => { try { return JSON.parse(row.value); } catch { return []; } })() : []);
  const pid = await projectId();
  let added = 0;
  for (const e of entries) {
    if (!e?.key || !e?.title || done.has(e.key)) continue;
    const num = (v: unknown, f: number) => { const n = Number(v); return Number.isFinite(n) ? Math.min(10, Math.max(1, n)) : f; };
    const scores = { impact: num(e.impact, 8), confidence: num(e.confidence, 8), effort: num(e.effort, 5), strategicValue: num(e.strategicValue, 8) };
    const analysis: IdeaAnalysis = {
      summary: String(e.summary || e.title),
      spec: Array.isArray(e.spec) ? e.spec.map(String) : [],
      acceptance: Array.isArray(e.acceptance) ? e.acceptance.map(String) : [],
      risks: Array.isArray(e.risks) ? e.risks.map(String) : [],
      verdict: "build",
      verdictReason: "Recommended in the project roadmap.",
    };
    const now = nowIso();
    await db.insert(schema.ideas).values({
      id: nanoid(), projectId: pid, cycleId: null,
      title: String(e.title).slice(0, 200),
      description: String(e.summary || e.title).slice(0, 4000),
      category: String(e.category || "feature"),
      ...scores,
      priorityScore: score(scores),
      status: "queued",
      source: "user",
      analysis: JSON.stringify(analysis),
      queueRank: await nextRank(),
      reason: "From the recommended roadmap",
      createdAt: now, updatedAt: now,
    });
    done.add(e.key);
    added++;
  }
  if (added) {
    const now = nowIso();
    await db.insert(schema.systemConfig).values({ key: "roadmap_imported", value: JSON.stringify([...done]), updatedAt: now })
      .onConflictDoUpdate({ target: schema.systemConfig.key, set: { value: JSON.stringify([...done]), updatedAt: now } });
    log.info({ added }, "Imported roadmap ideas into the queue");
    scheduleBackup(5_000, "after roadmap import");
  }
  return added;
}

/**
 * One-time repair: before the goal check existed (Nov 18), a cycle that only
 * touched index.html still marked its idea "shipped". Reopen those ideas, at
 * the front of the queue in their original order, so they actually get built.
 */
export async function reopenUnverifiedShipped(): Promise<number> {
  const FLAG = "reopened_unverified_shipped_v1";
  const [done] = await db.select().from(schema.systemConfig).where(eq(schema.systemConfig.key, FLAG));
  if (done) return 0;
  const rows = await db.select().from(schema.ideas)
    .where(and(eq(schema.ideas.status, "shipped"), eq(schema.ideas.source, "user"), sql`coalesce(${schema.ideas.attempts}, 0) = 0`, sql`coalesce(${schema.ideas.updatedAt}, ${schema.ideas.createdAt}) < '2026-11-18T05:20:00Z'`))
    .orderBy(asc(schema.ideas.queueRank), asc(schema.ideas.createdAt));
  let rank = (await nextRank(true)) - rows.length;
  for (const r of rows) {
    await db.update(schema.ideas).set({
      status: "queued",
      queueRank: rank++,
      reason: "Re-opened: it was marked shipped before goal checks existed, but was never actually built",
      updatedAt: nowIso(),
    }).where(eq(schema.ideas.id, r.id));
  }
  const now = nowIso();
  await db.insert(schema.systemConfig).values({ key: FLAG, value: String(rows.length), updatedAt: now })
    .onConflictDoUpdate({ target: schema.systemConfig.key, set: { value: String(rows.length), updatedAt: now } });
  if (rows.length) { log.info({ reopened: rows.map((r) => r.title) }, "Re-opened ideas wrongly marked shipped"); scheduleBackup(5_000, "after re-opening ideas"); }
  return rows.length;
}

/** On boot, anything left "building" was interrupted by a restart: put it back at the front. */
export async function recoverInterrupted() {
  const stuck = await db.select().from(schema.ideas).where(eq(schema.ideas.status, "building"));
  for (const s of stuck) await queueIdea(s.id, true);
  // No LLM calls at boot: an analysis that was interrupted is not redone here.
  // The item is queued as written, and the iteration's plan step completes
  // its contract (or a person presses Re-analyse).
  const evaluating = await db.select({ id: schema.ideas.id }).from(schema.ideas).where(eq(schema.ideas.status, "evaluating"));
  for (const e of evaluating) {
    await db.update(schema.ideas).set({ status: "queued", updatedAt: nowIso() }).where(eq(schema.ideas.id, e.id));
  }
  if (stuck.length || evaluating.length) log.info({ requeued: stuck.length, unanalysed: evaluating.length }, "Recovered idea queue");
}

function norm(t: string) { return t.toLowerCase().replace(/\bv\d+\b/g, "").replace(/[^a-z0-9]+/g, " ").trim(); }

const STOP = new Set(["a", "an", "the", "and", "or", "to", "of", "for", "with", "in", "on", "add", "adds", "adding", "new", "simple", "basic",
  "interactive", "implement", "introduce", "create", "build", "page", "feature", "improve", "enhanced", "version", "robust", "app", "user", "users", "via", "into", "using"]);
function keywords(t: string): Set<string> {
  return new Set(norm(t).split(" ").map((w) => w.replace(/s$/, "")).filter((w) => w.length > 2 && !STOP.has(w)));
}
/** Two titles describe the same thing when most of the shorter one's keywords appear in the other. */
function similar(a: Set<string>, b: Set<string>): boolean {
  if (!a.size || !b.size) return false;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared >= Math.max(1, Math.ceil(Math.min(a.size, b.size) * 0.67)) && (shared >= 2 || Math.min(a.size, b.size) === 1);
}

/**
 * The strategist's open proposals, deduped by title (it re-proposes the same
 * things often), minus anything already built, queued, dismissed or failed,
 * best first. Library ideas are excluded.
 */
async function rankedSuggestions(limit = 60) {
  const [system, recent] = await Promise.all([
    db.select().from(schema.ideas)
      .where(and(eq(schema.ideas.status, "proposed"), sql`coalesce(${schema.ideas.source}, 'system') = 'system'`))
      .orderBy(desc(schema.ideas.createdAt)).limit(400),
    db.select({ title: schema.ideas.title }).from(schema.ideas)
      .where(inArray(schema.ideas.status, ["selected", "shipped", "building", "queued", "evaluating", "dismissed", "failed", "blocked"])),
  ]);
  const takenKeys = recent.map((r) => keywords(r.title));
  const seen: Array<IdeaRow & { times: number; kw: Set<string> }> = [];
  for (const s of system) {
    const kw = keywords(s.title);
    if (!kw.size || takenKeys.some((t) => similar(kw, t))) continue;
    const prev = seen.find((x) => similar(kw, x.kw));
    if (prev) { prev.times++; continue; }
    seen.push({ ...s, times: 1, kw });
  }
  // Only suggestions the current operating mode allows.
  const mode = getOperatingMode();
  const rank = (i: IdeaRow & { times: number; priorityScore: number }) => i.priorityScore + Math.min(i.times, 5) * 20;
  return seen
    .filter((s) => eligibleInMode(mode, s))
    .map(({ kw: _kw, ...s }) => ({ ...s, priorityScore: score(s) }))
    .sort((a, b) => rank(b) - rank(a))
    .slice(0, limit);
}

/** Everything the Ideas page needs in one call. */
export async function getBoard() {
  await autoFill().catch((e) => log.warn({ error: (e as Error).message }, "Auto-fill failed"));
  const [queue, building, mine, systemIdeas, autoplan] = await Promise.all([
    getQueue(),
    db.select().from(schema.ideas).where(eq(schema.ideas.status, "building")).limit(1),
    db.select().from(schema.ideas).where(eq(schema.ideas.source, "user")).orderBy(desc(schema.ideas.createdAt)).limit(100),
    rankedSuggestions(60),
    getAutoplan(),
  ]);

  const mode = getOperatingMode();
  const next = await peekNext();

  const [lastCycle] = await db.select({ improvement: schema.evolutionCycles.selectedImprovement, status: schema.evolutionCycles.status })
    .from(schema.evolutionCycles).orderBy(desc(schema.evolutionCycles.cycleNumber)).limit(1);

  return {
    mode,
    building: building[0] || null,
    buildingCycle: building[0] ? null : lastCycle?.status === "running" ? lastCycle.improvement : null,
    next,
    nextSource: next ? "queue" : "strategist",
    nextHint: next ? null : mode === "paused"
      ? "The operating mode is paused: nothing will be built on schedule."
      : `Nothing queued fits "${mode}" mode (${kindsFor(mode).join(", ")}). The strategist may refill the backlog once a day; add an idea to decide for it.`,
    autoplan,
    queue,
    mine,
    system: systemIdeas,
    shippedCount: mine.filter((m) => m.status === "shipped").length,
  };
}

export async function getIdea(id: string) {
  const [row] = await db.select().from(schema.ideas).where(eq(schema.ideas.id, id));
  if (!row) return null;
  let cycle = null;
  if (row.pickedCycleId) {
    const [c] = await db.select({
      id: schema.evolutionCycles.id, cycleNumber: schema.evolutionCycles.cycleNumber, status: schema.evolutionCycles.status,
      newVersion: schema.evolutionCycles.newVersion, errorMessage: schema.evolutionCycles.errorMessage,
    }).from(schema.evolutionCycles).where(eq(schema.evolutionCycles.id, row.pickedCycleId));
    cycle = c || null;
  }
  return { ...row, cycle };
}

