/**
 * Delivery metrics, all computed from persisted records (no counters that can
 * drift). Primary: verified product improvements per week. Secondary: LLM
 * spend per verified improvement.
 */
import { sqlite } from "../db/index.js";
import { backlogQuality } from "./backlog.js";

const one = <T>(sql: string, ...p: unknown[]) => sqlite.prepare(sql).get(...p) as T;

export function deliveryMetrics(nowMs = Date.now()) {
  const weekAgo = new Date(nowMs - 7 * 86_400_000).toISOString();
  const status = sqlite.prepare("SELECT status, count(*) AS n FROM delivery_iterations GROUP BY status").all() as Array<{ status: string; n: number }>;
  const by = Object.fromEntries(status.map((s) => [s.status, s.n])) as Record<string, number>;
  const succeeded = by.SUCCEEDED ?? 0;

  const spendSucceeded = one<{ calls: number; tokens: number; cost: number }>(
    `SELECT count(*) AS calls, coalesce(sum(c.input_tokens + c.output_tokens), 0) AS tokens, coalesce(sum(c.estimated_cost), 0) AS cost
     FROM llm_calls c WHERE c.status IN ('ok', 'error') AND c.iteration_id IN (SELECT id FROM delivery_iterations)`);
  const timeRow = one<{ avg: number | null }>(
    "SELECT avg((julianday(finished_at) - julianday(started_at)) * 86400) AS avg FROM delivery_iterations WHERE status = 'SUCCEEDED' AND finished_at IS NOT NULL");

  const attempts = one<{ failed: number; recovered: number }>(
    `SELECT sum(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
            sum(CASE WHEN status = 'succeeded' AND attempt > 1 AND EXISTS (SELECT 1 FROM delivery_attempts p WHERE p.milestone_id = a.milestone_id AND p.attempt < a.attempt AND p.status = 'failed') THEN 1 ELSE 0 END) AS recovered
     FROM delivery_attempts a WHERE operation = 'implement'`);
  const retriesPerFeature = one<{ avg: number | null }>(
    `SELECT avg(n) AS avg FROM (SELECT m.feature_id, count(*) AS n FROM delivery_attempts a JOIN milestones m ON m.id = a.milestone_id
       WHERE a.status = 'failed' GROUP BY m.feature_id)`);
  const tests = one<{ added: number; passed: number; criteria: number; criteriaPassed: number; regressions: number }>(
    `SELECT coalesce(sum(tests_added), 0) AS added, coalesce(sum(tests_passed), 0) AS passed, coalesce(sum(criteria_total), 0) AS criteria,
            coalesce(sum(criteria_passed), 0) AS criteriaPassed, coalesce(sum(regression), 0) AS regressions FROM delivery_iterations WHERE status = 'SUCCEEDED'`);
  const regressionsAll = one<{ n: number }>("SELECT count(*) AS n FROM delivery_iterations WHERE regression = 1").n;

  const recent = sqlite.prepare("SELECT status FROM delivery_iterations WHERE status NOT IN ('NO_WORK') ORDER BY started_at DESC LIMIT 200").all() as Array<{ status: string }>;
  let streak = 0;
  for (const r of recent) { if (r.status === "SUCCEEDED") streak++; else break; }

  const weekly = one<{ n: number }>("SELECT count(*) AS n FROM delivery_iterations WHERE status = 'SUCCEEDED' AND finished_at >= ?", weekAgo).n;
  const weeks = sqlite.prepare(
    `SELECT strftime('%Y-%W', finished_at) AS week, sum(CASE WHEN status = 'SUCCEEDED' THEN 1 ELSE 0 END) AS delivered,
            sum(CASE WHEN status IN ('FAILED', 'PARTIALLY_SUCCEEDED', 'BUDGET_EXHAUSTED') THEN 1 ELSE 0 END) AS failed
     FROM delivery_iterations WHERE finished_at IS NOT NULL GROUP BY week ORDER BY week DESC LIMIT 12`).all();
  const featuresDone = one<{ n: number }>("SELECT count(*) AS n FROM features WHERE status = 'completed'").n;
  const milestonesDone = one<{ n: number }>("SELECT count(*) AS n FROM milestones WHERE status = 'done'").n;
  const retryRuns = one<{ total: number; ok: number }>(
    "SELECT count(*) AS total, sum(CASE WHEN status = 'SUCCEEDED' THEN 1 ELSE 0 END) AS ok FROM delivery_iterations WHERE recovered > 0");

  const per = (v: number) => (succeeded ? +(v / succeeded).toFixed(2) : null);
  return {
    primary: { verifiedImprovementsLast7Days: weekly },
    secondary: { llmCallsPerDelivery: per(spendSucceeded.calls), tokensPerDelivery: per(spendSucceeded.tokens), costPerDelivery: per(spendSucceeded.cost) },
    featuresCompleted: featuresDone,
    milestonesDelivered: milestonesDone,
    iterations: { succeeded, partial: by.PARTIALLY_SUCCEEDED ?? 0, failed: by.FAILED ?? 0, budgetExhausted: by.BUDGET_EXHAUSTED ?? 0, cancelled: by.CANCELLED ?? 0, retrying: by.RETRYING ?? 0, noWork: by.NO_WORK ?? 0 },
    acceptanceCriteriaPassed: tests.criteriaPassed,
    acceptanceCriteriaTotal: tests.criteria,
    testsAdded: tests.added,
    testsPassed: tests.passed,
    regressionsIntroduced: regressionsAll,
    failedAttempts: attempts.failed ?? 0,
    successfulRecoveries: attempts.recovered ?? 0,
    retrySuccessRate: retryRuns.total ? Math.round(((retryRuns.ok ?? 0) / retryRuns.total) * 100) : null,
    averageRetriesPerFeature: retriesPerFeature.avg !== null ? +retriesPerFeature.avg.toFixed(2) : null,
    averageSecondsPerDelivery: timeRow.avg !== null ? Math.round(timeRow.avg) : null,
    consecutiveSuccesses: streak,
    spend: spendSucceeded,
    weeks,
    backlog: backlogQuality(),
  };
}
