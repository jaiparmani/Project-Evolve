/**
 * One-time cadence change (Dec 2026, owner's request): 3 delivery runs a day,
 * one every 8 hours (00:00, 08:00, 16:00 UTC), instead of 1. Budget limits are
 * raised to fit three runs plus the nightly evals; everything stays on free
 * models ($0 hard stop unchanged).
 *
 * Applied only while the schedule is still the old default (hourly slots, one
 * run a day), so a schedule chosen later in the dashboard is never overridden.
 * Limits are only ever raised. Flag-guarded: runs once.
 */
import { sqlite } from "../db/index.js";
import { getSchedulerSettings, setSchedulerSettings } from "./scheduler.js";
import { getPolicy, setPolicy } from "../llm/budget.js";

export const CADENCE_FLAG = "cadence_3_per_day_v1";
export const RUNS_PER_DAY = 3;
export const INTERVAL_MINUTES = 8 * 60;

export function applyCadence(): string | null {
  if (sqlite.prepare("SELECT 1 FROM system_config WHERE key = ?").get(CADENCE_FLAG)) return null;
  const s = getSchedulerSettings();
  let note: string;
  if (s.maxRunsPerDay === 1 && s.intervalMinutes === 60) {
    setSchedulerSettings({ maxRunsPerDay: RUNS_PER_DAY, intervalMinutes: INTERVAL_MINUTES });
    const p = getPolicy();
    const up = (cur: number, want: number) => Math.max(cur, want);
    setPolicy({
      maxCallsPerDay: up(p.maxCallsPerDay, 110),
      maxTokensPerDay: up(p.maxTokensPerDay, 2_500_000),
      maxTokensPerMonth: up(p.maxTokensPerMonth, 30_000_000),
      agentDailyCaps: {
        implement: up(p.agentDailyCaps.implement ?? 0, 80),
        review: up(p.agentDailyCaps.review ?? 0, 80),
        plan: up(p.agentDailyCaps.plan ?? 0, 24),
        analyse: up(p.agentDailyCaps.analyse ?? 0, 30),
      },
    });
    note = `${RUNS_PER_DAY} runs a day, every ${INTERVAL_MINUTES / 60} hours`;
  } else {
    note = `left as chosen (${s.maxRunsPerDay}/day every ${s.intervalMinutes} min)`;
  }
  sqlite.prepare("INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .run(CADENCE_FLAG, JSON.stringify(note), new Date().toISOString());
  return note;
}
