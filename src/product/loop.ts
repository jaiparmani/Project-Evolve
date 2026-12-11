/**
 * The product loop (Q3/Q4 of the plan). Each job runs at most once per
 * period, decides from evidence, and only ever proposes: the owner approves.
 *
 *  - PM agent (weekly): turns how the owner uses the app into 1-2 feature
 *    proposals. Sees usage counts and feature titles only, never app data.
 *  - Analyst (weekly, no LLM): an app area unused for 3 weeks while the app
 *    was in use is proposed for retirement.
 *  - Model routing (daily, no LLM): when evals show a free model clearly beats
 *    the one a task uses, switching is proposed.
 *  - Monthly report: shipped features, how much each was used, cost.
 */
import { readdirSync, existsSync } from "fs";
import { resolve } from "path";
import { sqlite } from "../db/index.js";
import { config } from "../core/config.js";
import { childLogger } from "../core/logger.js";
import { usageSummary, activeDays } from "./usage.js";
import { proposeDecision, announceDecisions, type Decision } from "./decisions.js";

const log = childLogger("product-loop");

function lastRun(key: string): number {
  const v = (sqlite.prepare("SELECT value FROM system_config WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  return v ? Date.parse(v) || 0 : 0;
}
function markRun(key: string, now: Date) {
  sqlite.prepare("INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .run(key, now.toISOString(), now.toISOString());
}
const due = (key: string, everyMs: number, now: Date) => now.getTime() - lastRun(key) >= everyMs;
const DAY = 86_400_000;

// ---------- Analyst: unused areas ----------

/** The app's tool areas, from its page templates. */
export function appAreas(appDir = config.app.dir): string[] {
  const dir = resolve(appDir, "src/views/tools");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".html")).map((f) => f.replace(/\.html$/, "")).filter((a) => !["overview", "layout", "nav"].includes(a));
}

export function proposeRetirements(now = new Date(), areas = appAreas()): Decision[] {
  const windowDays = 21;
  const used = activeDays(windowDays, now);
  if (used < 7) return []; // too little use to judge anything
  const usage = new Map(usageSummary(windowDays, now).map((u) => [u.area, u]));
  // Only areas that have existed for the whole window: never judge something just shipped.
  const lastSeen = new Map((sqlite.prepare("SELECT area, max(day) AS last FROM app_usage GROUP BY area").all() as Array<{ area: string; last: string }>).map((r) => [r.area, r.last]));
  const trackingSince = (sqlite.prepare("SELECT min(day) AS d FROM app_usage").get() as { d: string | null }).d;
  const windowStart = new Date(now.getTime() - windowDays * DAY).toISOString().slice(0, 10);
  if (!trackingSince || trackingSince > windowStart) return [];
  const out: Decision[] = [];
  for (const area of areas) {
    if (usage.get(area)) continue;
    const ever = lastSeen.get(area);
    const d = proposeDecision({
      kind: "retire", source: "analyst", title: `Retire ${area}? Not opened in 3 weeks`,
      brief: `You opened the app on ${used} of the last ${windowDays} days but never opened ${area}${ever ? ` (last used ${ever})` : ""}. Unused tools make the app slower to scan and cost agent time to maintain.`,
      recommendation: `Remove ${area} from the navigation; its data stays and nothing is deleted. Skip if you still want it there.`,
      confidence: Math.min(90, 50 + used * 2), payload: { area },
    }, now);
    if (d) out.push(d);
  }
  return out.slice(0, 2);
}

// ---------- Model routing from evals ----------

/** Eval agent → the router task whose model it measures. */
const EVAL_TASK: Record<string, string> = { review: "review", qa: "review", recovery: "analyse", plan: "plan" };

export async function proposeModelSwitches(now = new Date()): Promise<Decision[]> {
  const { gatewayTaskModels } = await import("../llm/router.js");
  const current = gatewayTaskModels() as Record<string, string | undefined>;
  const since = new Date(now.getTime() - 30 * DAY).toISOString();
  const rows = sqlite.prepare("SELECT agent, model, sum(passed) AS passed, count(*) AS n FROM eval_results WHERE error IS NULL AND model IS NOT NULL AND created_at >= ? GROUP BY agent, model").all(since) as Array<{ agent: string; model: string; passed: number; n: number }>;
  const byTask = new Map<string, Map<string, { passed: number; n: number }>>();
  for (const r of rows) {
    const task = EVAL_TASK[r.agent];
    if (!task) continue;
    const m = byTask.get(task) ?? new Map();
    const cur = m.get(r.model) ?? { passed: 0, n: 0 };
    m.set(r.model, { passed: cur.passed + r.passed, n: cur.n + r.n });
    byTask.set(task, m);
  }
  const out: Decision[] = [];
  for (const [task, models] of byTask) {
    const rate = (x: { passed: number; n: number }) => Math.round((x.passed / x.n) * 100);
    const now_ = current[task] ?? null;
    const all = [...models.values()].reduce((a, b) => ({ passed: a.passed + b.passed, n: a.n + b.n }), { passed: 0, n: 0 });
    const baseline = now_ && models.get(now_) && models.get(now_)!.n >= 4 ? models.get(now_)! : all;
    if (baseline.n < 4) continue;
    const best = [...models.entries()].filter(([m, s]) => m !== now_ && /:free$/.test(m) && s.n >= 4).sort((a, b) => rate(b[1]) - rate(a[1]))[0];
    if (!best || rate(best[1]) < 75 || rate(best[1]) - rate(baseline) < 20) continue;
    const d = proposeDecision({
      kind: "model", source: "evals", title: `Switch the ${task} agent to ${best[0]}`,
      brief: `Over the last 30 days of evals, ${best[0]} passed ${best[1].passed}/${best[1].n} (${rate(best[1])}%) of the ${task} cases, against ${rate(baseline)}% for ${now_ ?? "the gateway's mix of models"}. It is a free model, so this costs nothing.`,
      recommendation: `Switch. Evals keep measuring it; a worse score later would propose switching back.`,
      confidence: Math.min(90, 40 + best[1].n * 5), payload: { task, model: best[0], from: now_ },
    }, now);
    if (d) out.push(d);
  }
  return out;
}

// ---------- PM agent ----------

export async function proposeFeatures(now = new Date()): Promise<Decision[]> {
  const days = activeDays(30, now);
  if (days < 5) { log.info({ activeDays: days }, "PM agent: not enough use of the app yet to learn from"); return []; }
  const usage = usageSummary(30, now).slice(0, 20);
  const features = sqlite.prepare("SELECT title, status FROM features WHERE status NOT IN ('superseded') ORDER BY CASE status WHEN 'completed' THEN 0 WHEN 'active' THEN 1 ELSE 2 END, value_score DESC LIMIT 25").all() as Array<{ title: string; status: string }>;
  const { chatForTask } = await import("../llm/router.js");
  const prompt = `You are the product manager of a personal app with exactly one user (habits, todos, notes, small tools; money and health pages are planned). Propose at most 2 new features that would make the app more useful to this person, based ONLY on how they use it.

HOW THE APP WAS USED (last 30 days; ${days} active days; views = page opens, actions = things saved):
${usage.map((u) => `- ${u.area}: ${u.views} views, ${u.actions} actions, on ${u.activeDays} days, last ${u.lastUsed}`).join("\n") || "- no detail"}

FEATURES (shipped, in progress, or already in the backlog — do not propose these again):
${features.map((f) => `- [${f.status}] ${f.title}`).join("\n")}

Rules: each proposal must cite the usage evidence that motivates it. Prefer deepening what is used heavily over adding new tools. No accounts, sharing, payments or paid services. Nothing that sends personal data to third parties.

Return JSON: {"proposals":[{"title":"short, outcome-focused","problem":"what the user struggles with","evidence":"the usage numbers that show it","outcome":"what they can do once it ships","acceptance":["2-4 observable criteria"],"confidence":0-100}]}`;
  const r = await chatForTask("strategize", [
    { role: "system", content: "You are a careful product manager. Reply with ONLY valid JSON." },
    { role: "user", content: prompt },
  ], { jsonMode: true, maxTokens: 2000, timeoutMs: 120_000 });
  const raw = (r.data as { proposals?: unknown }).proposals;
  const { normTitle } = await import("../delivery/backlog.js");
  const existing = new Set(features.map((f) => normTitle(f.title)));
  const out: Decision[] = [];
  for (const p of (Array.isArray(raw) ? raw : []).slice(0, 2) as Array<Record<string, unknown>>) {
    const title = String(p.title ?? "").trim();
    const acceptance = (Array.isArray(p.acceptance) ? p.acceptance : []).map(String).filter(Boolean).slice(0, 4);
    if (title.length < 8 || acceptance.length < 2 || existing.has(normTitle(title))) continue;
    const d = proposeDecision({
      kind: "feature", source: "pm-agent", title,
      brief: `Problem: ${String(p.problem ?? "").slice(0, 400)}\nEvidence: ${String(p.evidence ?? "").slice(0, 400)}\nOutcome: ${String(p.outcome ?? "").slice(0, 400)}`,
      recommendation: "Add it to the backlog; the engine plans and ships it in small milestones.",
      confidence: Number(p.confidence) || 50,
      payload: { description: `${String(p.outcome ?? title)}\n\nWhy: ${String(p.problem ?? "")} (${String(p.evidence ?? "")})`, acceptance, valueScore: 72 },
    }, now);
    if (d) out.push(d);
  }
  return out;
}

// ---------- Monthly report ----------

export function monthlyReportText(now = new Date()): string {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const month = start.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
  const shipped = sqlite.prepare(`SELECT f.title AS feature, m.title AS milestone FROM delivery_iterations i LEFT JOIN features f ON f.id = i.feature_id LEFT JOIN milestones m ON m.id = i.milestone_id
    WHERE i.status = 'SUCCEEDED' AND i.started_at >= ? AND i.started_at < ? ORDER BY i.started_at`).all(start.toISOString(), end.toISOString()) as Array<{ feature: string | null; milestone: string | null }>;
  const runs = sqlite.prepare("SELECT status, count(*) AS n FROM delivery_iterations WHERE started_at >= ? AND started_at < ? GROUP BY status").all(start.toISOString(), end.toISOString()) as Array<{ status: string; n: number }>;
  const spend = sqlite.prepare("SELECT count(*) AS calls, coalesce(sum(estimated_cost), 0) AS cost FROM llm_calls WHERE status IN ('ok','error') AND created_at >= ? AND created_at < ?").get(start.toISOString(), end.toISOString()) as { calls: number; cost: number };
  const usage = sqlite.prepare("SELECT area, sum(views) AS views, sum(actions) AS actions FROM app_usage WHERE day >= ? AND day < ? GROUP BY area ORDER BY sum(views) DESC").all(start.toISOString().slice(0, 10), end.toISOString().slice(0, 10)) as Array<{ area: string; views: number; actions: number }>;
  const days = (sqlite.prepare("SELECT count(DISTINCT day) AS n FROM app_usage WHERE day >= ? AND day < ?").get(start.toISOString().slice(0, 10), end.toISOString().slice(0, 10)) as { n: number }).n;
  const decided = sqlite.prepare("SELECT status, count(*) AS n FROM decisions WHERE decided_at >= ? AND decided_at < ? GROUP BY status").all(start.toISOString(), end.toISOString()) as Array<{ status: string; n: number }>;
  const succeeded = runs.find((r) => r.status === "SUCCEEDED")?.n ?? 0;
  const total = runs.reduce((a, r) => a + r.n, 0);
  return [
    `Project Evolve · ${month}`, "",
    `Shipped ${shipped.length} milestone${shipped.length === 1 ? "" : "s"} (${succeeded}/${total} runs succeeded):`,
    ...shipped.slice(0, 15).map((s) => `• ${s.feature ?? "?"} — ${s.milestone ?? ""}`),
    "", `You used the app on ${days} days.${usage.length ? " Most used: " + usage.slice(0, 5).map((u) => `${u.area} (${u.views} views, ${u.actions} saves)`).join(", ") : ""}`,
    `Cost: ${spend.calls} LLM calls · $${spend.cost.toFixed(2)}${shipped.length ? ` · ${Math.round(spend.calls / shipped.length)} calls per shipped milestone` : ""}`,
    decided.length ? `Decisions: ${decided.map((d) => `${d.n} ${d.status}`).join(", ")}` : "",
  ].filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n");
}

// ---------- Scheduling ----------

export async function runProductLoop(now = new Date()): Promise<{ proposed: number }> {
  const proposed: Decision[] = [];
  if (due("product_analyst_at", 7 * DAY, now)) { proposed.push(...proposeRetirements(now)); markRun("product_analyst_at", now); }
  if (due("product_routing_at", DAY, now)) { proposed.push(...await proposeModelSwitches(now)); markRun("product_routing_at", now); }
  if (due("product_pm_at", 7 * DAY, now)) {
    markRun("product_pm_at", now); // even if the call fails: at most one LLM call a week
    try { proposed.push(...await proposeFeatures(now)); } catch (e) { log.warn({ error: (e as Error).message }, "PM agent failed"); }
  }
  if (now.getUTCDate() === 1 && due("product_monthly_at", 20 * DAY, now)) {
    markRun("product_monthly_at", now);
    const { sendTelegram } = await import("../notify/telegram.js");
    await sendTelegram(monthlyReportText(now));
  }
  await announceDecisions(proposed);
  return { proposed: proposed.length };
}
