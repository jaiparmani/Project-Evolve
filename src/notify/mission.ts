/**
 * Mission Control: one answer to "what shipped, is it live, what did it cost,
 * what's blocked, what's next, how good are the agents". Feeds the dashboard
 * (GET /api/mission-control), the digest text (GET /api/digest, and
 * POST /telegram/brief for telegram-router's combined brief) and the push sent
 * after each run (src/notify/telegram.ts). Read-only, no LLM calls.
 */
import { sqlite } from "../db/index.js";
import { pathsToProbe } from "../delivery/runtime.js";

const parse = <T>(s: unknown, d: T): T => { try { return s ? JSON.parse(String(s)) as T : d; } catch { return d; } };

interface IterRow {
  id: string; status: string; feature_id: string | null; milestone_id: string | null; error: string | null; commit_sha: string | null;
  tests_added: number; tests_passed: number; criteria_total: number; criteria_passed: number; verification: string | null; started_at: string; finished_at: string | null;
}
interface Check { id: string; name: string; passed: boolean; detail: string }

function appBase(): string {
  return `${(process.env.RENDER_EXTERNAL_URL || process.env.EVOLVE_PUBLIC_URL || "").replace(/\/+$/, "")}/app/`;
}

function describeIteration(it: IterRow) {
  const f = it.feature_id ? sqlite.prepare("SELECT title FROM features WHERE id = ?").get(it.feature_id) as { title: string } | undefined : undefined;
  const m = it.milestone_id ? sqlite.prepare("SELECT seq, title, description, acceptance FROM milestones WHERE id = ?").get(it.milestone_id) as { seq: number; title: string; description: string | null; acceptance: string | null } | undefined : undefined;
  const total = it.feature_id ? (sqlite.prepare("SELECT count(*) AS n FROM milestones WHERE feature_id = ?").get(it.feature_id) as { n: number }).n : 0;
  const checks = parse<{ checks?: Check[] }>(it.verification, {}).checks ?? [];
  const reviewers = /reviewers: ([^)]+)\)/.exec(checks.find((c) => c.id === "reviewed")?.detail ?? "")?.[1]?.split(", ") ?? [];
  const qa = checks.find((c) => c.id === "user_acceptance");
  const journeys = /browser journeys: (\d+)\/(\d+) passed/.exec(qa?.detail ?? "");
  // The page a user would open: named in the milestone, else the view the change touched.
  const files = (parse<{ diff?: { files?: Array<{ path: string }> } }>(it.verification, {}).diff?.files ?? []).map((x) => x.path);
  const fromFiles = files.map((f) => { const m = /(?:^|\/)(?:src\/views\/tools\/([\w-]+)\.html|public\/tools\/([\w-]+)\.(?:js|css))$/.exec(f); return m?.[1] ?? m?.[2]; })
    .find((x) => x && !["overview", "nav", "layout"].includes(x));
  const page = (m ? pathsToProbe([m.title, m.description ?? "", ...parse<string[]>(m.acceptance, [])]).find((p) => p !== "/" && !p.startsWith("/api/")) : undefined)
    ?? (fromFiles ? `/tools/${fromFiles}/` : undefined);
  return {
    id: it.id, status: it.status, startedAt: it.started_at, finishedAt: it.finished_at,
    feature: f?.title ?? null, milestone: m?.title ?? null, milestoneSeq: m?.seq ?? null, milestones: total,
    commit: it.commit_sha?.slice(0, 7) ?? null, error: it.error?.slice(0, 300) ?? null,
    testsPassed: it.tests_passed, testsAdded: it.tests_added, criteria: `${it.criteria_passed}/${it.criteria_total}`,
    reviewers, qa: qa ? { passed: qa.passed, journeys: journeys ? `${journeys[1]}/${journeys[2]}` : null } : null,
    url: page ? appBase() + page.replace(/^\//, "") : appBase(),
  };
}

export function missionControl(now = new Date()) {
  const since = new Date(now.getTime() - 7 * 86_400_000).toISOString();
  const last = sqlite.prepare("SELECT * FROM delivery_iterations WHERE status NOT IN ('CANCELLED') ORDER BY started_at DESC LIMIT 1").get() as IterRow | undefined;
  const shipped = (sqlite.prepare("SELECT * FROM delivery_iterations WHERE status = 'SUCCEEDED' AND started_at >= ? ORDER BY started_at DESC").all(since) as IterRow[]).map(describeIteration);
  const pending = parse<{ sha?: string; at?: string } | null>((sqlite.prepare("SELECT value FROM system_config WHERE key = 'delivery_deploy_pending'").get() as { value: string } | undefined)?.value, null);
  const active = sqlite.prepare("SELECT id, title FROM features WHERE status = 'active' ORDER BY started_at LIMIT 1").get() as { id: string; title: string } | undefined;
  const progress = active ? sqlite.prepare("SELECT seq, title, status FROM milestones WHERE feature_id = ? ORDER BY seq").all(active.id) as Array<{ seq: number; title: string; status: string }> : [];
  const nextUp = sqlite.prepare(`SELECT title, status, value_score FROM features WHERE status IN ('planned', 'proposed', 'deferred')
    ORDER BY CASE status WHEN 'planned' THEN 0 ELSE 1 END, value_score DESC LIMIT 3`).all() as Array<{ title: string; status: string; value_score: number }>;
  const blocked = sqlite.prepare("SELECT title, blocked_reason FROM features WHERE status = 'blocked'").all() as Array<{ title: string; blocked_reason: string | null }>;
  const dayStart = now.toISOString().slice(0, 10);
  const spend = sqlite.prepare(`SELECT count(*) AS calls, coalesce(sum(input_tokens + output_tokens), 0) AS tokens, coalesce(sum(estimated_cost), 0) AS cost,
    sum(CASE WHEN agent LIKE 'eval:%' THEN 1 ELSE 0 END) AS evalCalls FROM llm_calls WHERE status IN ('ok', 'error') AND created_at >= ?`).get(dayStart) as { calls: number; tokens: number; cost: number; evalCalls: number };
  const breaker = parse<{ state?: string; until?: string | null }>((sqlite.prepare("SELECT value FROM system_config WHERE key = 'llm_breaker'").get() as { value: string } | undefined)?.value, {});
  const nextRun = (sqlite.prepare("SELECT value FROM system_config WHERE key = 'scheduler_next_run_at'").get() as { value: string } | undefined)?.value ?? null;
  const evals = sqlite.prepare(`SELECT agent, sum(passed) AS passed, count(*) AS scored, sum(CASE WHEN kind = 'bug' THEN 1 ELSE 0 END) AS bugs,
    sum(CASE WHEN kind = 'bug' AND passed = 1 THEN 1 ELSE 0 END) AS caught FROM eval_results WHERE error IS NULL AND created_at >= ? GROUP BY agent ORDER BY agent`).all(new Date(now.getTime() - 30 * 86_400_000).toISOString()) as Array<{ agent: string; passed: number; scored: number; bugs: number; caught: number }>;
  const decisions = sqlite.prepare("SELECT id, kind, title, recommendation, confidence, created_at FROM decisions WHERE status = 'pending' ORDER BY created_at DESC LIMIT 10").all() as Array<{ id: string; kind: string; title: string; recommendation: string | null; confidence: number | null; created_at: string }>;
  const since30 = new Date(now.getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
  const usedDays = (sqlite.prepare("SELECT count(DISTINCT day) AS n FROM app_usage WHERE day > ?").get(since30) as { n: number }).n;
  const topAreas = sqlite.prepare("SELECT area, sum(views) AS views, sum(actions) AS actions FROM app_usage WHERE day > ? GROUP BY area ORDER BY sum(views) + 2 * sum(actions) DESC LIMIT 5").all(since30) as Array<{ area: string; views: number; actions: number }>;
  return {
    generatedAt: now.toISOString(),
    decisions,
    usage: { activeDays30: usedDays, topAreas },
    lastRun: last ? describeIteration(last) : null,
    live: pending ? { state: "waiting to deploy", since: pending.at ?? null, commit: pending.sha?.slice(0, 7) ?? null } : { state: "live" },
    shippedLast7Days: shipped,
    activeFeature: active ? { title: active.title, done: progress.filter((p) => p.status === "done").length, total: progress.length, milestones: progress } : null,
    nextUp, blocked: blocked.map((b) => ({ title: b.title, reason: (b.blocked_reason ?? "").slice(0, 300) })),
    today: { calls: spend.calls, evalCalls: spend.evalCalls ?? 0, tokens: spend.tokens, costUsd: Math.round(spend.cost * 10000) / 10000 },
    llm: { breaker: breaker.state ?? "closed", until: breaker.until ?? null },
    nextRun,
    evals: evals.map((e) => ({ ...e, passRate: e.scored ? Math.round((e.passed / e.scored) * 100) : null })),
  };
}

const STATUS_ICON: Record<string, string> = { SUCCEEDED: "✅", PARTIALLY_SUCCEEDED: "🟡", BLOCKED: "⛔", FAILED: "❌", BUDGET_EXHAUSTED: "⏸", RETRYING: "🔁", NO_WORK: "💤" };

/** Plain text (no Markdown, so nothing needs escaping) for Telegram and the API. */
export function digestText(mc = missionControl()): string {
  const day = new Date(mc.generatedAt).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  const lines = [`Project Evolve · ${day}`];
  const r = mc.lastRun;
  if (r) {
    const what = r.feature ? `${r.feature}${r.milestone ? ` — ${r.milestone}` : ""}${r.milestoneSeq ? ` (${r.milestoneSeq}/${r.milestones})` : ""}` : "no feature";
    lines.push("", `${STATUS_ICON[r.status] ?? "•"} ${r.status === "SUCCEEDED" ? "Shipped" : r.status.replace(/_/g, " ").toLowerCase()}: ${what}`);
    if (r.status === "SUCCEEDED") {
      lines.push(`   ${mc.live.state === "live" ? "Live" : "Waiting to deploy"}: ${r.url}`);
      const bits = [`${r.testsPassed} tests pass`, `criteria ${r.criteria}`];
      if (r.reviewers.length) bits.push(`${r.reviewers.length} reviewer${r.reviewers.length > 1 ? "s" : ""} agreed`);
      if (r.qa?.journeys) bits.push(`browser journeys ${r.qa.journeys}`);
      lines.push(`   ${bits.join(" · ")}`);
    } else if (r.error) lines.push(`   ${r.error.split("\n")[0].slice(0, 200)}`);
  }
  if (mc.activeFeature) lines.push("", `Building: ${mc.activeFeature.title} (${mc.activeFeature.done}/${mc.activeFeature.total} milestones)`);
  if (mc.nextUp.length) lines.push(`Next: ${mc.nextUp.map((n) => n.title.split(":")[0]).join(" → ")}`);
  for (const b of mc.blocked) lines.push(`Blocked: ${b.title} — ${b.reason.split("\n")[0].slice(0, 140)}`);
  lines.push("", `Today: ${mc.today.calls} LLM calls${mc.today.evalCalls ? ` (${mc.today.evalCalls} evals)` : ""} · $${mc.today.costUsd.toFixed(2)}${mc.llm.breaker !== "closed" ? ` · LLM paused until ${mc.llm.until}` : ""}`);
  if (mc.decisions.length) lines.push(`Decisions waiting for you: ${mc.decisions.length} (${mc.decisions.slice(0, 2).map((d) => d.title).join("; ")})`);
  if (mc.evals.length) lines.push(`Agents (30d evals): ${mc.evals.map((e) => `${e.agent} ${e.passRate ?? "–"}%${e.bugs ? ` (caught ${e.caught}/${e.bugs})` : ""}`).join(" · ")}`);
  return lines.join("\n");
}
