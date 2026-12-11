/**
 * The feature backlog: strategic objectives → features → milestones.
 *
 * Selection is deterministic (no LLM): keep working on the active feature
 * until it is done or blocked; otherwise take the highest-value selectable
 * feature that the operating mode allows. Trivial items are never selected as
 * features; restructureBacklog() folds them into coherent features (or keeps
 * them as subtasks), without deleting any historical idea.
 */
import { nanoid } from "nanoid";
import { sqlite } from "../db/index.js";
import { getOperatingMode, eligibleInMode, kindOf, type Kind } from "../core/modes.js";
import { estimateScores, isTrivial, mergeScores, selectable, sizeOf, valueScore, type FeatureScores, type FeatureSize } from "./sizing.js";

export type FeatureStatus = "proposed" | "planned" | "active" | "completed" | "blocked" | "deferred" | "superseded";
export type MilestoneStatus = "pending" | "in_progress" | "partial" | "done" | "blocked";

export interface FeatureRow {
  id: string; objective_id: string | null; epic: string | null; title: string; description: string; kind: Kind;
  status: FeatureStatus; size: FeatureSize | null; value_score: number; scores: string | null; acceptance: string | null;
  dependencies: string | null; estimated_iterations: number | null; estimated_calls: number | null; source: string;
  source_idea_ids: string | null; blocked_reason: string | null; failures: number;
  created_at: string; updated_at: string | null; started_at: string | null; completed_at: string | null;
}

export interface MilestoneRow {
  id: string; feature_id: string; seq: number; title: string; description: string | null;
  layers: string | null; subtasks: string | null; acceptance: string | null; test_plan: string | null; files: string | null;
  status: MilestoneStatus; attempts: number; partial_patch: string | null; progress_notes: string | null; last_error: string | null;
  delivered_iteration_id: string | null; commit_sha: string | null; created_at: string; updated_at: string | null; completed_at: string | null;
  scope_reduced?: number | null;
}

export interface MilestoneSpec {
  title: string;
  description: string;
  /** backend / frontend / integration / testing / acceptance */
  layers: string[];
  subtasks: string[];
  acceptance: string[];
  testPlan: string[];
  files: { create: string[]; modify: string[] };
}

/** A milestone that has failed this many attempts (across iterations) is blocked. */
/** Failed attempts (across runs) before a milestone is blocked; each run also stops after EVOLVE_MAX_CORRECTIONS. */
export const MAX_MILESTONE_ATTEMPTS = 16;
/** A feature whose milestones were blocked this many times is blocked. */
export const MAX_FEATURE_FAILURES = 3;

const now = () => new Date().toISOString();
export const parseJson = <T>(raw: string | null | undefined, fallback: T): T => {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
};

// ---------- Objectives ----------

export function ensureObjective(title: string, description = ""): string {
  const found = sqlite.prepare("SELECT id FROM objectives WHERE title = ?").get(title) as { id: string } | undefined;
  if (found) return found.id;
  const id = nanoid();
  sqlite.prepare("INSERT INTO objectives (id, title, description, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)").run(id, title, description, now(), now());
  return id;
}

// ---------- Features ----------

export interface NewFeature {
  title: string;
  description: string;
  kind?: Kind;
  epic?: string | null;
  objectiveId?: string | null;
  source?: string;
  sourceIdeaIds?: string[];
  acceptance?: string[];
  dependencies?: string[];
  scores?: Partial<FeatureScores>;
}

export function normTitle(t: string): string {
  return t.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\b(the|a|an|and|with|for|to|of|in)\b/g, " ").replace(/\s+/g, " ").trim();
}

export function findFeatureByTitle(title: string): FeatureRow | null {
  const key = normTitle(title);
  const rows = sqlite.prepare("SELECT * FROM features WHERE status != 'superseded'").all() as FeatureRow[];
  return rows.find((r) => normTitle(r.title) === key) ?? null;
}

export function createFeature(f: NewFeature): FeatureRow {
  const dup = findFeatureByTitle(f.title);
  if (dup) return dup;
  const input = { title: f.title, description: f.description, source: f.source, sourceItems: f.sourceIdeaIds?.length };
  const scores = mergeScores(estimateScores(input), f.scores);
  const size = sizeOf(input, scores);
  const id = nanoid();
  sqlite.prepare(
    `INSERT INTO features (id, objective_id, epic, title, description, kind, status, size, value_score, scores, acceptance, dependencies,
       estimated_iterations, estimated_calls, source, source_idea_ids, failures, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'proposed', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  ).run(
    id, f.objectiveId ?? null, f.epic ?? null, f.title.slice(0, 200), f.description, f.kind ?? "feature", size, valueScore(scores),
    JSON.stringify(scores), JSON.stringify(f.acceptance ?? []), JSON.stringify(f.dependencies ?? []),
    scores.effortIterations, scores.effortIterations * 4, f.source ?? "system", JSON.stringify(f.sourceIdeaIds ?? []), now(), now(),
  );
  return getFeature(id)!;
}

export function getFeature(id: string): FeatureRow | null {
  return (sqlite.prepare("SELECT * FROM features WHERE id = ?").get(id) as FeatureRow | undefined) ?? null;
}

export function listFeatures(): FeatureRow[] {
  return sqlite.prepare(
    `SELECT * FROM features ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'planned' THEN 1 WHEN 'proposed' THEN 2 WHEN 'blocked' THEN 3 WHEN 'deferred' THEN 4 WHEN 'completed' THEN 5 ELSE 6 END,
       value_score DESC, created_at`,
  ).all() as FeatureRow[];
}

export function setFeatureStatus(id: string, status: FeatureStatus, reason: string | null = null) {
  sqlite.prepare(
    `UPDATE features SET status = ?, blocked_reason = ?, updated_at = ?,
       started_at = CASE WHEN ? = 'active' AND started_at IS NULL THEN ? ELSE started_at END,
       completed_at = CASE WHEN ? = 'completed' THEN ? ELSE completed_at END
     WHERE id = ?`,
  ).run(status, reason, now(), status, now(), status, now(), id);
}

export function updateFeatureScores(id: string, given: Partial<FeatureScores> | null | undefined) {
  const f = getFeature(id);
  if (!f || !given) return;
  const input = { title: f.title, description: f.description, source: f.source, sourceItems: parseJson<string[]>(f.source_idea_ids, []).length };
  const scores = mergeScores(parseJson<FeatureScores>(f.scores, estimateScores(input)), given);
  sqlite.prepare("UPDATE features SET scores = ?, value_score = ?, size = ?, estimated_iterations = ?, updated_at = ? WHERE id = ?")
    .run(JSON.stringify(scores), valueScore(scores), sizeOf(input, scores), scores.effortIterations, now(), id);
}

function dependenciesDone(f: FeatureRow): boolean {
  const deps = parseJson<string[]>(f.dependencies, []);
  if (!deps.length) return true;
  return deps.every((d) => {
    const row = (getFeature(d) ?? findFeatureByTitle(d));
    return !row || row.status === "completed";
  });
}

/**
 * The feature to work on now. Continues the active feature unless it is
 * blocked; never selects a trivial item; respects the operating mode.
 */
export function selectFeature(mode = getOperatingMode()): { feature: FeatureRow; reason: string } | null {
  if (mode === "paused") return null;
  const active = sqlite.prepare("SELECT * FROM features WHERE status = 'active' ORDER BY started_at LIMIT 1").get() as FeatureRow | undefined;
  if (active) return { feature: active, reason: "Continuing the active feature" };

  const candidates = (sqlite.prepare("SELECT * FROM features WHERE status IN ('proposed', 'planned', 'deferred')").all() as FeatureRow[])
    .filter((f) => selectable(f.size))
    .filter((f) => eligibleInMode(mode, { kind: f.kind, source: f.source }))
    .filter((f) => f.failures < MAX_FEATURE_FAILURES)
    .filter(dependenciesDone)
    .sort((a, b) =>
      // A planned feature is cheaper to start (its plan is reused).
      (b.status === "planned" ? 1 : 0) - (a.status === "planned" ? 1 : 0)
      || b.value_score - a.value_score
      || a.created_at.localeCompare(b.created_at));
  const pick = candidates[0];
  if (!pick) return null;
  setFeatureStatus(pick.id, "active");
  return { feature: getFeature(pick.id)!, reason: `Highest-value ${pick.size} ${pick.kind} feature (value ${pick.value_score})` };
}

// ---------- Milestones ----------

export function getMilestones(featureId: string): MilestoneRow[] {
  return sqlite.prepare("SELECT * FROM milestones WHERE feature_id = ? ORDER BY seq").all(featureId) as MilestoneRow[];
}

export function getMilestone(id: string): MilestoneRow | null {
  return (sqlite.prepare("SELECT * FROM milestones WHERE id = ?").get(id) as MilestoneRow | undefined) ?? null;
}

/** Persist a feature plan once. A feature that already has milestones keeps them (no replanning). */
export function saveMilestones(featureId: string, specs: MilestoneSpec[]): MilestoneRow[] {
  const existing = getMilestones(featureId);
  if (existing.length) return existing;
  const insert = sqlite.prepare(
    `INSERT INTO milestones (id, feature_id, seq, title, description, layers, subtasks, acceptance, test_plan, files, status, attempts, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
  );
  sqlite.transaction(() => {
    specs.forEach((m, i) => insert.run(
      nanoid(), featureId, i + 1, m.title.slice(0, 200), m.description, JSON.stringify(m.layers), JSON.stringify(m.subtasks),
      JSON.stringify(m.acceptance), JSON.stringify(m.testPlan), JSON.stringify(m.files), now(), now(),
    ));
    sqlite.prepare("UPDATE features SET status = CASE WHEN status = 'proposed' THEN 'planned' ELSE status END, estimated_calls = ?, updated_at = ? WHERE id = ?")
      .run(specs.length * 4, now(), featureId);
  })();
  return getMilestones(featureId);
}

/** The milestone to work on next: an unfinished one first, in order. */
export function nextMilestone(featureId: string): MilestoneRow | null {
  return (sqlite.prepare(
    "SELECT * FROM milestones WHERE feature_id = ? AND status IN ('in_progress', 'partial', 'pending') ORDER BY seq LIMIT 1",
  ).get(featureId) as MilestoneRow | undefined) ?? null;
}

export function updateMilestone(id: string, patch: Partial<Pick<MilestoneRow,
  "status" | "partial_patch" | "progress_notes" | "last_error" | "delivered_iteration_id" | "commit_sha" | "completed_at">>) {
  const keys = Object.keys(patch) as Array<keyof typeof patch>;
  if (!keys.length) return;
  sqlite.prepare(`UPDATE milestones SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`)
    .run(...keys.map((k) => patch[k] ?? null), now(), id);
}

/** Take the next attempt number for a milestone (persisted, survives restarts). */
export function nextAttempt(milestoneId: string): number {
  // Never reuse a recorded attempt number (a counter reset by an older unblock would collide).
  return (sqlite.prepare(`UPDATE milestones SET attempts = max(attempts, coalesce((SELECT max(attempt) FROM delivery_attempts WHERE milestone_id = milestones.id), 0)) + 1,
    status = CASE WHEN status = 'pending' THEN 'in_progress' ELSE status END, updated_at = ? WHERE id = ? RETURNING attempts`)
    .get(now(), milestoneId) as { attempts: number }).attempts;
}

/** After a milestone is delivered: done, and the feature completes when it was the last one. */
export function completeMilestone(id: string, iterationId: string, sha: string): { featureCompleted: boolean } {
  const m = getMilestone(id);
  if (!m) return { featureCompleted: false };
  updateMilestone(id, { status: "done", delivered_iteration_id: iterationId, commit_sha: sha, completed_at: now(), partial_patch: null, last_error: null });
  const left = (sqlite.prepare("SELECT count(*) AS n FROM milestones WHERE feature_id = ? AND status != 'done'").get(m.feature_id) as { n: number }).n;
  if (left === 0) { setFeatureStatus(m.feature_id, "completed"); return { featureCompleted: true }; }
  return { featureCompleted: false };
}

/**
 * Adaptive scope reduction: the milestone becomes its smallest useful part and
 * the rest is inserted right after it as a new milestone (nothing is lost).
 * Allowed once per milestone, so scope can't keep shrinking to nothing.
 */
export function reduceMilestone(id: string, smaller: {
  title: string; description: string; acceptance: string[]; files: { create: string[]; modify: string[] };
  remaining: { title: string; description: string; acceptance: string[] };
}): { reduced: MilestoneRow; remaining: MilestoneRow } | null {
  const m = getMilestone(id);
  if (!m || m.scope_reduced) return null;
  const original = { create: [] as string[], modify: [] as string[], ...(JSON.parse(m.files || "{}") as object) };
  const files = smaller.files.create.length + smaller.files.modify.length ? smaller.files : original;
  const remainingAcceptance = smaller.remaining.acceptance.length ? smaller.remaining.acceptance
    : (JSON.parse(m.acceptance || "[]") as string[]).filter((a) => !smaller.acceptance.includes(a));
  const remainingId = nanoid();
  sqlite.transaction(() => {
    // Make room after this milestone (two steps: seq is unique per feature).
    sqlite.prepare("UPDATE milestones SET seq = -seq - 1 WHERE feature_id = ? AND seq > ?").run(m.feature_id, m.seq);
    sqlite.prepare("UPDATE milestones SET seq = -seq WHERE feature_id = ? AND seq < 0").run(m.feature_id);
    sqlite.prepare(
      `UPDATE milestones SET title = ?, description = ?, acceptance = ?, files = ?, test_plan = ?, scope_reduced = 1,
         progress_notes = ?, updated_at = ? WHERE id = ?`,
    ).run(smaller.title, smaller.description, JSON.stringify(smaller.acceptance), JSON.stringify(files), JSON.stringify(smaller.acceptance.map((a) => `Test: ${a}`)),
      `Scope reduced from "${m.title}"; the rest is milestone ${m.seq + 1}.`, now(), id);
    sqlite.prepare(
      `INSERT INTO milestones (id, feature_id, seq, title, description, layers, subtasks, acceptance, test_plan, files, status, attempts, scope_reduced, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, 1, ?, ?)`,
    ).run(remainingId, m.feature_id, m.seq + 1, smaller.remaining.title, smaller.remaining.description || `Rest of "${m.title}"`, m.layers, "[]",
      JSON.stringify(remainingAcceptance), JSON.stringify(remainingAcceptance.map((a) => `Test: ${a}`)), m.files, now(), now());
  })();
  return { reduced: getMilestone(id)!, remaining: getMilestone(remainingId)! };
}

/** A milestone that cannot be delivered blocks its feature, so selection moves on. */
export function blockMilestone(id: string, reason: string) {
  const m = getMilestone(id);
  if (!m) return;
  updateMilestone(id, { status: "blocked", last_error: reason.slice(0, 2000) });
  sqlite.prepare("UPDATE features SET failures = failures + 1, status = 'blocked', blocked_reason = ?, updated_at = ? WHERE id = ?")
    .run(`Milestone ${m.seq} "${m.title}" blocked: ${reason.slice(0, 400)}`, now(), m.feature_id);
}

/** Let a blocked feature be picked again (operator action); its blocked milestones restart. */
export function unblockFeature(id: string) {
  // Attempt numbers keep counting (each one is recorded once); the blocking allowance starts afresh.
  const at = now();
  sqlite.prepare("UPDATE milestones SET status = 'pending', unblocked_at = ? WHERE feature_id = ? AND status = 'blocked'").run(at, id);
  sqlite.prepare("UPDATE milestones SET unblocked_at = ? WHERE feature_id = ? AND status IN ('pending', 'in_progress')").run(at, id);
  setFeatureStatus(id, getMilestones(id).length ? "planned" : "proposed");
}

/**
 * One-time repair: features blocked before the browser-level runtime gate and QA
 * agent existed (Dec 10 2026) were judged by a pipeline that missed real breakage
 * and couldn't tell a test-expectation mismatch from a broken feature. Unblock
 * them once so they are retried under the new checks. Returns the titles unblocked.
 */
export const UNBLOCK_FLAG = "unblocked_after_browser_gate_v1";
export function unblockAfterBrowserGate(cutoff = "2026-12-10T12:00:00Z"): string[] {
  if (sqlite.prepare("SELECT 1 FROM system_config WHERE key = ?").get(UNBLOCK_FLAG)) return [];
  const rows = sqlite.prepare("SELECT id, title FROM features WHERE status = 'blocked' AND coalesce(updated_at, created_at) < ?").all(cutoff) as Array<{ id: string; title: string }>;
  for (const r of rows) unblockFeature(r.id);
  sqlite.prepare("INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .run(UNBLOCK_FLAG, JSON.stringify(rows.map((r) => r.title)), now());
  return rows.map((r) => r.title);
}

/**
 * One-time: put the design system first, then a "Today" home screen built on it.
 * Raises the shell feature's value, creates Today (depends on the shell) if
 * missing, and never duplicates. Runs once the shell feature exists; flag-guarded.
 */
export const PRODUCT_FOUNDATIONS_FLAG = "product_foundations_v1";
export const TODAY_TITLE = "Today home screen: habits, due todos and a daily summary";
export function queueProductFoundations(): string[] {
  if (sqlite.prepare("SELECT 1 FROM system_config WHERE key = ?").get(PRODUCT_FOUNDATIONS_FLAG)) return [];
  const shell = (sqlite.prepare("SELECT * FROM features WHERE status != 'superseded' AND lower(title) LIKE 'shared app shell%' ORDER BY created_at LIMIT 1").get() as FeatureRow | undefined);
  if (!shell) return []; // retried on the next boot, once the roadmap has been imported
  const changed: string[] = [];
  const raise = (id: string, v: number) => sqlite.prepare("UPDATE features SET value_score = ?, updated_at = ? WHERE id = ?").run(v, now(), id);
  raise(shell.id, 90);
  changed.push(shell.title);
  let today = (sqlite.prepare("SELECT * FROM features WHERE status != 'superseded' AND lower(title) LIKE 'today home screen%' LIMIT 1").get() as FeatureRow | undefined) ?? null;
  if (!today) {
    today = createFeature({
      title: TODAY_TITLE,
      kind: "feature",
      source: "user",
      dependencies: [shell.id],
      description: "A Today screen at / that is the app's home: today's habits with one-tap check-in, todos due today or overdue, and a short summary (habits done, todos left, current streaks). Built on the shared design system (tokens, cards, buttons, empty states, toasts), linked first in the shared navigation, with a JSON API (GET api/today, POST api/today/habits/:id/check) and tests.",
      acceptance: [
        "GET / renders the Today page with today's habits, due todos and a summary, using the shared design system",
        "A habit can be checked in with one tap and the summary updates",
        "Today is the first item in the shared navigation",
      ],
      scores: { userImpact: 9, productValue: 9, technicalSignificance: 7, completeness: 8, dependencies: 6, effortIterations: 4, risk: 3, roadmapRelevance: 9 },
    });
    changed.push(today.title);
  }
  raise(today.id, 88);
  sqlite.prepare("INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .run(PRODUCT_FOUNDATIONS_FLAG, JSON.stringify(changed), now());
  return changed;
}

/**
 * One-time: re-rank the roadmap around what a single owner actually uses.
 * Money tracker, offline install and calendar first; adds a Health page and a
 * What's new page (both depend on the shell); demotes engine-dashboard
 * features. Never duplicates; flag-guarded; waits for the shell feature.
 */
export const YEAR_PLAN_FLAG = "year_plan_features_v1";
export function queueYearPlanFeatures(): string[] {
  if (sqlite.prepare("SELECT 1 FROM system_config WHERE key = ?").get(YEAR_PLAN_FLAG)) return [];
  const byPrefix = (prefix: string) => (sqlite.prepare("SELECT * FROM features WHERE status != 'superseded' AND lower(title) LIKE ? ORDER BY created_at LIMIT 1").get(`${prefix.toLowerCase()}%`) as FeatureRow | undefined) ?? null;
  const shell = byPrefix("shared app shell");
  if (!shell) return []; // retried on the next boot
  const changed: string[] = [];
  const update = (f: FeatureRow, score: number, description?: string, acceptance?: string[]) => {
    sqlite.prepare("UPDATE features SET value_score = ?, description = ?, acceptance = ?, updated_at = ? WHERE id = ?")
      .run(score, description ?? f.description, acceptance ? JSON.stringify(acceptance) : f.acceptance, now(), f.id);
    changed.push(f.title);
  };

  const money = byPrefix("expense and budget tracker");
  if (money) update(money, 80,
    "A money tracker for one person. Amounts are stored as integer paise (never floats) and shown with INR formatting. Each entry has a date, an amount, a category and a note. Categories can be managed and each category has a monthly budget. A month view shows spent versus budget per category with a simple accessible chart that has a text alternative. Bank statements can be imported from CSV with a preview and duplicate detection (same date, amount and note) before anything is saved. Entries can be exported to CSV. Data stays local to the app in a JSON file store like the other tools. It only tracks and visualises money; it never gives investment advice.",
    [
      "Entries are stored as integer paise and displayed as INR (for example 1234.50 is stored as 123450 and shown as ₹1,234.50); no floating-point amounts are persisted",
      "A month view shows spent versus budget per category, with an accessible chart that has a text alternative",
      "Importing a bank-statement CSV shows a preview first and skips duplicates (same date, amount and note)",
      "Entries can be exported to CSV and data persists in the app's local JSON store across restarts",
    ]);

  const pwa = byPrefix("installable offline app");
  if (pwa) update(pwa, 78,
    "Make the app installable and usable offline: a web app manifest with icons, and a service worker that caches the app shell and pages for offline use, using a network-first strategy for api/ calls. An offline fallback page is shown when a page is not cached and the network is down. The app can be installed to a phone home screen. It must work under the /app/ path prefix, so all URLs are relative and the manifest and service worker scope is \"./\".",
    [
      "A web app manifest with icons is served and linked from every page, with relative URLs and scope \"./\" so it works under /app/",
      "A service worker caches the app shell and pages, uses network-first for api/ calls, and shows an offline fallback page when offline",
      "The app is installable on a phone home screen and the shell loads with the network off",
    ]);

  const cal = byPrefix("calendar planner");
  if (cal) update(cal, 74, cal.description?.trim() ? undefined : "A calendar planner: a month and week view of the owner's events, with add, edit and delete, stored locally in the app's JSON store.");

  const scores = { userImpact: 8, productValue: 8, technicalSignificance: 6, completeness: 8, dependencies: 6, effortIterations: 4, risk: 3, roadmapRelevance: 8 };
  if (!byPrefix("health page")) {
    const f = createFeature({
      title: "Health page: today's activity, sleep and a 7-day trend from Apple Health",
      kind: "feature", source: "user", dependencies: [shell.id], scores,
      description: "A page at tools/health/, linked in the shared navigation, that reads the owner's data from the host endpoint fetch(\"../integrations/health/summary\"). It returns {\"configured\":true,\"today\":{\"date\",\"steps\",\"exerciseMinutes\",\"sleepHours\",\"activeEnergy\",\"restingHeartRate\"},\"last7\":[same shape],\"links\":[]} or {\"configured\":false}. The page shows today's numbers and a 7-day trend for steps and sleep (accessible, with text alternatives), and a friendly \"Connect Apple Health\" note when not configured or when the request fails. Health data is read-only and never stored by the app. Tests use made-up values.",
      acceptance: [
        "tools/health/ is linked in the shared navigation and shows today's steps, exercise minutes, sleep, active energy and resting heart rate from ../integrations/health/summary",
        "A 7-day trend for steps and sleep is shown, accessible with text alternatives",
        "When the response is {\"configured\":false} or the request fails, a friendly \"Connect Apple Health\" note is shown; nothing is stored by the app",
      ],
    });
    update(f, 76);
    sqlite.prepare("UPDATE features SET updated_at = ? WHERE id = ?").run(now(), f.id);
  }
  if (!byPrefix("what's new")) {
    const f = createFeature({
      title: "What's new page: every shipped feature with a link to try it",
      kind: "feature", source: "user", dependencies: [shell.id], scores,
      description: "A page at tools/whats-new/, linked in the shared navigation, that fetches fetch(\"../api/mission-control\") from the host (JSON with shippedLast7Days: [{feature, milestone, finishedAt, url}]) and lists each shipped change with its date and a link to try it, with empty and error states.",
      acceptance: [
        "tools/whats-new/ is linked in the shared navigation and lists each item of shippedLast7Days with its feature, milestone, date and a link",
        "An empty list shows a friendly empty state",
        "A failed request shows an error state instead of a broken page",
      ],
    });
    update(f, 70);
  }

  for (const p of ["mission control dashboard page", "feature backlog and iteration history dashboard", "llm usage, budget and system health dashboard"]) {
    const f = byPrefix(p);
    if (f) update(f, 35);
  }

  sqlite.prepare("INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .run(YEAR_PLAN_FLAG, JSON.stringify(changed), now());
  return changed;
}

// ---------- Restructuring the old backlog ----------

interface IdeaLite { id: string; title: string; description: string; category: string; source: string | null; status: string; kind: string | null }

const BUCKETS: Array<{ key: string; test: RegExp; title: string; description: string; kind: Kind }> = [
  { key: "a11y", test: /\b(aria|accessib|a11y|screen reader|keyboard)\b/i, kind: "enhancement",
    title: "Accessible app across every page",
    description: "Make every page usable with a keyboard and a screen reader: landmarks, labels, focus order and visible focus, announced status changes, sufficient contrast. Verified by automated accessibility checks in tests." },
  { key: "tooling", test: /\b(lint|eslint|prettier|pre-?commit|husky|type declarations?|jest|unit tests?|testing framework|test harness)\b/i, kind: "reliability",
    title: "Engineering quality gates: linting, type checks and a test harness",
    description: "One working quality pipeline for the app: lint and type-check scripts that pass, a test runner that runs every test file, and tests for the core modules." },
  { key: "docs", test: /\b(readme|document|documentation|changelog|guidelines)\b/i, kind: "enhancement",
    title: "In-app help and project documentation",
    description: "A help page in the app that explains each feature, plus a README covering setup, scripts and architecture." },
  { key: "security", test: /\b(security|headers?|csp|helmet|xss|sanitis|sanitiz)\b/i, kind: "reliability",
    title: "Hardened app security",
    description: "Security headers and a content security policy, input validation on every API, and tests that prove unsafe input is rejected." },
  { key: "visual", test: /\b(polish|visual|design|style|theme|colou?r|font|layout|responsive)\b/i, kind: "enhancement",
    title: "Consistent design system and responsive layout",
    description: "Shared design tokens, one layout and navigation shell used by every page, and layouts that work from phone to desktop." },
];

/**
 * Fold the old idea backlog into features. Idempotent: ideas get a
 * feature_id once linked and are never deleted. Only items that were really
 * in the queue (queued, failed, blocked, or proposed by a user) are folded;
 * old AI suggestions that were never queued stay as history. Distinct substantial ideas
 * become their own feature; trivial ones are grouped by theme into one
 * coherent feature each (or left as history when nothing fits).
 */
export function restructureBacklog(): { featuresCreated: number; ideasLinked: number } {
  const ideas = sqlite.prepare(
    `SELECT id, title, description, category, source, status, kind FROM ideas
     WHERE feature_id IS NULL AND (status IN ('queued', 'failed', 'blocked', 'ready', 'analysing') OR (source = 'user' AND status = 'proposed'))
     ORDER BY CASE WHEN source = 'user' THEN 0 ELSE 1 END, created_at`,
  ).all() as IdeaLite[];
  if (!ideas.length) return { featuresCreated: 0, ideasLinked: 0 };

  const objective = ensureObjective("Grow the app into a useful personal productivity suite",
    "Substantial, working capabilities users can rely on, delivered one coherent feature at a time.");
  const before = (sqlite.prepare("SELECT count(*) AS n FROM features").get() as { n: number }).n;
  const link = sqlite.prepare("UPDATE ideas SET feature_id = ?, updated_at = ? WHERE id = ?");
  let linked = 0;

  // Group duplicates by normalised title.
  const groups = new Map<string, IdeaLite[]>();
  for (const i of ideas) {
    const k = normTitle(i.title);
    if (!k) continue;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(i);
  }

  const bucketItems = new Map<string, IdeaLite[]>();
  sqlite.transaction(() => {
    for (const group of groups.values()) {
      const head = group.find((g) => g.source === "user") ?? group[0];
      const desc = group.map((g) => g.description).sort((a, b) => b.length - a.length)[0] || head.title;
      const category = String(head.category || "").split("|")[0];
      if (!isTrivial({ title: head.title, description: desc, source: head.source ?? undefined })) {
        const f = createFeature({
          title: head.title, description: desc, kind: kindOf({ kind: head.kind, category }),
          objectiveId: objective, source: head.source === "user" ? "user" : "system", sourceIdeaIds: group.map((g) => g.id),
        });
        for (const g of group) { link.run(f.id, now(), g.id); linked++; }
        continue;
      }
      const bucket = BUCKETS.find((b) => b.test.test(`${head.title} ${category}`));
      if (bucket) (bucketItems.get(bucket.key) ?? bucketItems.set(bucket.key, []).get(bucket.key)!).push(...group);
      // Trivial and themeless: stays in history as an unlinked idea.
    }

    for (const b of BUCKETS) {
      const items = bucketItems.get(b.key);
      if (!items?.length) continue;
      const subtasks = [...new Set(items.map((i) => i.title))];
      const f = createFeature({
        title: b.title, kind: b.kind, epic: `bucket:${b.key}`, objectiveId: objective, source: "system",
        description: `${b.description}\n\nConsolidates ${subtasks.length} earlier backlog item${subtasks.length === 1 ? "" : "s"}: ${subtasks.slice(0, 12).join("; ")}.`,
        sourceIdeaIds: items.map((i) => i.id),
        scores: { completeness: 7, effortIterations: 2 },
      });
      for (const i of items) { link.run(f.id, now(), i.id); linked++; }
    }
  })();

  const after = (sqlite.prepare("SELECT count(*) AS n FROM features").get() as { n: number }).n;
  return { featuresCreated: after - before, ideasLinked: linked };
}

/** Backlog quality: how much of the open backlog is real, selectable work. */
export function backlogQuality() {
  const rows = sqlite.prepare("SELECT size, status FROM features WHERE status NOT IN ('completed', 'superseded')").all() as Array<{ size: string; status: string }>;
  const open = rows.length;
  const selectableCount = rows.filter((r) => selectable(r.size)).length;
  return { open, selectable: selectableCount, trivial: rows.filter((r) => r.size === "trivial").length, blocked: rows.filter((r) => r.status === "blocked").length,
    score: open ? Math.round((selectableCount / open) * 100) : 0 };
}
