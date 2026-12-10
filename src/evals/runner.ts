/**
 * Eval runner: runs golden cases through the real agents (real gateway, real
 * prompts) inside an eval context, scores them, and stores the results.
 *
 * - Calls are logged as eval:<agent> under iteration id eval-<runId>, so they
 *   never use a delivery agent's caps; maxCallsPerIteration bounds a run.
 * - Cases that ran least recently go first, so a small nightly budget rotates
 *   through the whole suite.
 * - An infrastructure failure (timeout, outage) is recorded as an error and not
 *   scored; a budget/breaker/quota stop ends the run.
 */
import { readdirSync, readFileSync, existsSync } from "fs";
import { resolve } from "path";
import { execSync } from "child_process";
import { nanoid } from "nanoid";
import { sqlite } from "../db/index.js";
import { childLogger } from "../core/logger.js";
import { runInIteration, LLMCallError } from "../llm/budget.js";
import { reviewDelivery } from "../agents/critic.js";
import { acceptanceTest } from "../agents/qa.js";
import { recoverMilestone } from "../agents/recovery.js";
import { planFeature } from "../agents/architect.js";
import { scorePlan, scoreQa, scoreRecovery, scoreReview } from "./score.js";
import type { CaseOutcome, EvalAgent, EvalCase } from "./types.js";

const log = childLogger("evals");

export const CASES_DIR = resolve(process.cwd(), "evals/cases");

export function loadCases(dir = CASES_DIR): EvalCase[] {
  if (!existsSync(dir)) return [];
  const out: EvalCase[] = [];
  const seen = new Set<string>();
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
    const parsed = JSON.parse(readFileSync(resolve(dir, f), "utf-8")) as EvalCase | EvalCase[];
    for (const c of Array.isArray(parsed) ? parsed : [parsed]) {
      if (!c?.id || !c.agent || seen.has(c.id)) throw new Error(`Invalid or duplicate eval case in ${f}: ${c?.id ?? "(no id)"}`);
      seen.add(c.id);
      out.push(c);
    }
  }
  return out;
}

export interface EvalDeps {
  review: typeof reviewDelivery;
  qa: typeof acceptanceTest;
  recover: typeof recoverMilestone;
  plan: typeof planFeature;
}
const realDeps: EvalDeps = { review: reviewDelivery, qa: acceptanceTest, recover: recoverMilestone, plan: planFeature };

async function runCase(c: EvalCase, d: EvalDeps): Promise<CaseOutcome> {
  switch (c.agent) {
    case "review": return scoreReview(c, await d.review({ ...c.input, gates: ["(eval) automated gates assumed passed"] }));
    case "qa": return scoreQa(c, await d.qa(c.input));
    case "recovery": return scoreRecovery(c, await d.recover(c.input));
    case "plan": return scorePlan(c, await d.plan(c.input.feature, c.input.ctx));
  }
}

/** Least recently run first; never-run cases first of all. Interleaves agents so a short run covers each. */
export function pickCases(cases: EvalCase[], limit: number, filter: { agents?: EvalAgent[]; ids?: string[] } = {}): EvalCase[] {
  let pool = cases;
  if (filter.ids?.length) pool = pool.filter((c) => filter.ids!.includes(c.id));
  if (filter.agents?.length) pool = pool.filter((c) => filter.agents!.includes(c.agent));
  const last = new Map((sqlite.prepare("SELECT case_id, max(created_at) AS at FROM eval_results GROUP BY case_id").all() as Array<{ case_id: string; at: string }>).map((r) => [r.case_id, r.at]));
  const byAgent = new Map<string, EvalCase[]>();
  for (const c of [...pool].sort((a, b) => (last.get(a.id) ?? "").localeCompare(last.get(b.id) ?? "") || a.id.localeCompare(b.id))) {
    byAgent.set(c.agent, [...(byAgent.get(c.agent) ?? []), c]);
  }
  const out: EvalCase[] = [];
  while (out.length < limit && [...byAgent.values()].some((l) => l.length)) {
    for (const l of byAgent.values()) { const c = l.shift(); if (c && out.length < limit) out.push(c); }
  }
  return out;
}

function gitSha(): string | null {
  if (process.env.RENDER_GIT_COMMIT) return process.env.RENDER_GIT_COMMIT.slice(0, 10);
  try { return execSync("git rev-parse --short HEAD", { stdio: "pipe" }).toString().trim(); } catch { return null; }
}

export interface EvalRunResult { runId: string; status: "completed" | "stopped" | "failed"; cases: number; passed: number; errors: number; calls: number; note?: string }

export async function runEvals(opts: { trigger: string; maxCases?: number; agents?: EvalAgent[]; ids?: string[]; deps?: Partial<EvalDeps>; cases?: EvalCase[] }): Promise<EvalRunResult> {
  const deps = { ...realDeps, ...opts.deps };
  const all = opts.cases ?? loadCases();
  const picked = pickCases(all, opts.maxCases ?? 12, { agents: opts.agents, ids: opts.ids });
  const runId = nanoid(10);
  const now = () => new Date().toISOString();
  sqlite.prepare("INSERT INTO eval_runs (id, trigger, git_sha, status, started_at) VALUES (?, ?, ?, 'running', ?)").run(runId, opts.trigger, gitSha(), now());
  const iterationId = `eval-${runId}`;
  let passed = 0, errors = 0, done = 0;
  let status: EvalRunResult["status"] = "completed";
  let note: string | undefined;
  const insert = sqlite.prepare("INSERT INTO eval_results (id, run_id, case_id, agent, kind, passed, detail, model, duration_ms, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const lastModel = sqlite.prepare("SELECT model FROM llm_calls WHERE iteration_id = ? AND status = 'ok' ORDER BY created_at DESC LIMIT 1");

  await runInIteration({ iterationId, agentPrefix: "eval:" }, async () => {
    for (const c of picked) {
      const t0 = Date.now();
      try {
        const o = await runCase(c, deps);
        const model = o.model ?? (lastModel.get(iterationId) as { model: string } | undefined)?.model ?? null;
        insert.run(nanoid(), runId, c.id, c.agent, c.kind, o.passed ? 1 : 0, o.detail.slice(0, 600), model, Date.now() - t0, null, now());
        if (o.passed) passed++;
      } catch (e) {
        errors++;
        const msg = (e as Error).message.slice(0, 400);
        insert.run(nanoid(), runId, c.id, c.agent, c.kind, 0, "not scored", null, Date.now() - t0, msg, now());
        // Budget, breaker or quota: stop here; a timeout or outage on one case: go on.
        if (e instanceof LLMCallError && ["budget", "breaker", "quota"].includes(e.kind)) { status = "stopped"; note = msg; done++; break; }
      }
      done++;
    }
  }).catch((e) => { status = "failed"; note = (e as Error).message.slice(0, 400); });

  const calls = (sqlite.prepare("SELECT count(*) AS n FROM llm_calls WHERE iteration_id = ? AND status IN ('ok', 'error')").get(iterationId) as { n: number }).n;
  sqlite.prepare("UPDATE eval_runs SET status = ?, cases = ?, passed = ?, calls = ?, note = ?, finished_at = ? WHERE id = ?").run(status, done, passed, calls, note ?? null, now(), runId);
  log.info({ runId, status, cases: done, passed, errors, calls }, "Eval run finished");
  return { runId, status, cases: done, passed, errors, calls, note };
}

// ---------- Scorecard ----------

export interface AgentScore { agent: string; scored: number; passed: number; passRate: number | null; errors: number; caught?: number; bugs?: number; falseRejects?: number; goods?: number }

/** Accuracy per agent and per served model over a window; errors (infra) are counted but not scored. */
export function scorecard(days = 30) {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const rows = sqlite.prepare("SELECT agent, kind, passed, model, error FROM eval_results WHERE created_at >= ?").all(since) as Array<{ agent: string; kind: string; passed: number; model: string | null; error: string | null }>;
  const agents = new Map<string, AgentScore>();
  const models = new Map<string, { agent: string; model: string; scored: number; passed: number }>();
  for (const r of rows) {
    const a = agents.get(r.agent) ?? { agent: r.agent, scored: 0, passed: 0, passRate: null, errors: 0, caught: 0, bugs: 0, falseRejects: 0, goods: 0 };
    if (r.error) { a.errors++; agents.set(r.agent, a); continue; }
    a.scored++; a.passed += r.passed;
    if (r.kind === "bug") { a.bugs!++; a.caught! += r.passed; }
    if (r.kind === "good") { a.goods!++; if (!r.passed) a.falseRejects!++; }
    agents.set(r.agent, a);
    const key = `${r.agent}|${r.model ?? "?"}`;
    const m = models.get(key) ?? { agent: r.agent, model: r.model ?? "?", scored: 0, passed: 0 };
    m.scored++; m.passed += r.passed;
    models.set(key, m);
  }
  for (const a of agents.values()) a.passRate = a.scored ? Math.round((a.passed / a.scored) * 100) : null;
  const lastRun = sqlite.prepare("SELECT * FROM eval_runs ORDER BY started_at DESC LIMIT 1").get() ?? null;
  const failing = sqlite.prepare(`SELECT r.case_id, r.agent, r.detail, r.model, r.created_at FROM eval_results r
    JOIN (SELECT case_id, max(created_at) AS at FROM eval_results WHERE error IS NULL GROUP BY case_id) l ON l.case_id = r.case_id AND l.at = r.created_at
    WHERE r.passed = 0 AND r.error IS NULL ORDER BY r.created_at DESC LIMIT 20`).all();
  return {
    windowDays: days,
    totalCases: (() => { try { return loadCases().length; } catch { return null; } })(),
    agents: [...agents.values()].sort((x, y) => x.agent.localeCompare(y.agent)),
    models: [...models.values()].map((m) => ({ ...m, passRate: Math.round((m.passed / m.scored) * 100) })).sort((x, y) => x.agent.localeCompare(y.agent) || y.passRate - x.passRate),
    failingNow: failing,
    lastRun,
  };
}
