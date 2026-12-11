/**
 * apple-health integration (your own Cloudflare Worker, ../apple-health): daily
 * Health metrics fill in habits automatically and feed an owner-only summary
 * the app's pages can show.
 *
 * Configure on Render: APPLE_HEALTH_URL (the Worker URL) and APPLE_HEALTH_TOKEN
 * (its INGEST_TOKEN). Health data is read at runtime only: it never goes into
 * an LLM prompt, and agent-written code never sees the token (child-env.ts).
 */
import http from "http";
import { sqlite } from "../db/index.js";
import { config } from "../core/config.js";
import { childLogger } from "../core/logger.js";

const log = childLogger("health");
const LINKS_KEY = "health_habit_links";

/** Metrics a habit can be linked to (all daily numbers from apple-health). */
export const HEALTH_METRICS = ["steps", "exerciseMinutes", "activeEnergy", "sleepHours", "mindfulMinutes", "distanceKm", "standMinutes", "flightsClimbed"] as const;
export type HealthMetric = typeof HEALTH_METRICS[number];
export interface HabitLink { habitId: string; metric: HealthMetric; min: number }
export type DailyMetrics = { date: string } & Partial<Record<HealthMetric | "restingHeartRate" | "hrv", number>>;

export function healthConfigured(): boolean {
  return !!(process.env.APPLE_HEALTH_URL?.trim() && process.env.APPLE_HEALTH_TOKEN?.trim());
}

let cache: { at: number; days: DailyMetrics[] } | null = null;

/** Recent daily records, newest last. Cached 10 minutes. */
export async function fetchSeries(fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<DailyMetrics[]> {
  if (cache && now - cache.at < 10 * 60_000) return cache.days;
  const base = process.env.APPLE_HEALTH_URL!.trim().replace(/\/+$/, "");
  const res = await fetchImpl(`${base}/api/series`, { headers: { authorization: `Bearer ${process.env.APPLE_HEALTH_TOKEN!.trim()}` }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`apple-health answered ${res.status}`);
  const body = await res.json() as unknown;
  const raw = Array.isArray(body) ? body : Array.isArray((body as { days?: unknown })?.days) ? (body as { days: unknown[] }).days : Array.isArray((body as { series?: unknown })?.series) ? (body as { series: unknown[] }).series : [];
  const days = raw.filter((d): d is DailyMetrics => !!d && typeof d === "object" && typeof (d as DailyMetrics).date === "string" && /^\d{4}-\d{2}-\d{2}$/.test((d as DailyMetrics).date))
    .sort((a, b) => a.date.localeCompare(b.date)).slice(-90);
  cache = { at: now, days };
  return days;
}
export function clearHealthCache() { cache = null; }

export function habitLinks(): HabitLink[] {
  try {
    const v = (sqlite.prepare("SELECT value FROM system_config WHERE key = ?").get(LINKS_KEY) as { value: string } | undefined)?.value;
    return v ? (JSON.parse(v) as HabitLink[]) : [];
  } catch { return []; }
}

export function setHabitLinks(raw: unknown): HabitLink[] {
  if (!Array.isArray(raw)) throw new Error("Send a list of { habitId, metric, min }");
  const links = raw.slice(0, 20).map((l) => {
    const o = (l ?? {}) as Record<string, unknown>;
    const metric = String(o.metric) as HealthMetric;
    if (typeof o.habitId !== "string" || !o.habitId.trim()) throw new Error("Each link needs a habitId");
    if (!HEALTH_METRICS.includes(metric)) throw new Error(`metric must be one of ${HEALTH_METRICS.join(", ")}`);
    const min = Number(o.min);
    if (!Number.isFinite(min) || min <= 0) throw new Error("min must be a positive number");
    return { habitId: o.habitId.trim().slice(0, 100), metric, min };
  });
  sqlite.prepare("INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .run(LINKS_KEY, JSON.stringify(links), new Date().toISOString());
  return links;
}

/** The app's own API, called directly on its port (no owner gate in between). */
export type AppApi = (method: "GET" | "POST", path: string, body?: unknown) => Promise<{ status: number; json: unknown }>;
export const childApi: AppApi = (method, path, body) => new Promise((resolve, reject) => {
  const data = body === undefined ? undefined : JSON.stringify(body);
  const req = http.request({ host: "127.0.0.1", port: config.deploy.port, method, path, timeout: 10_000, headers: data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {} }, (res) => {
    let s = ""; res.on("data", (c) => (s += c)); res.on("end", () => { let json: unknown = null; try { json = JSON.parse(s); } catch { /* not JSON */ } resolve({ status: res.statusCode ?? 0, json }); });
  });
  req.on("error", reject); req.on("timeout", () => req.destroy(new Error("timeout")));
  if (data) req.write(data);
  req.end();
});

/**
 * Check in each linked habit for today and yesterday (the Shortcut often runs
 * late) when the metric reached its target. Never un-checks anything.
 */
export async function autofillHabits(opts: { now?: Date; fetchImpl?: typeof fetch; api?: AppApi } = {}): Promise<Array<{ habitId: string; date: string; metric: string; value: number }>> {
  const links = habitLinks();
  if (!healthConfigured() || !links.length) return [];
  const api = opts.api ?? childApi;
  const now = opts.now ?? new Date();
  const days = await fetchSeries(opts.fetchImpl, now.getTime());
  const dates = [new Date(now.getTime() - 86_400_000), now].map((d) => d.toISOString().slice(0, 10));
  const list = await api("GET", "/api/habits");
  const habits = Array.isArray(list.json) ? list.json as Array<{ id: string; completions?: string[] }> : [];
  const done: Array<{ habitId: string; date: string; metric: string; value: number }> = [];
  for (const link of links) {
    const habit = habits.find((h) => h.id === link.habitId);
    if (!habit) continue;
    for (const date of dates) {
      const value = days.find((d) => d.date === date)?.[link.metric];
      if (typeof value !== "number" || value < link.min || habit.completions?.includes(date)) continue;
      const r = await api("POST", `/api/habits/${encodeURIComponent(habit.id)}/toggle`, { date });
      if (r.status < 300) { done.push({ habitId: habit.id, date, metric: link.metric, value }); (habit.completions ??= []).push(date); }
    }
  }
  if (done.length) log.info({ checkedIn: done.length }, "Habits filled in from Health data");
  return done;
}

/** Owner-only summary for the app's pages: today, the last 7 days, and links. */
export async function healthSummary(now = new Date()) {
  if (!healthConfigured()) return { configured: false as const };
  const days = await fetchSeries(fetch, now.getTime());
  const pick = (d: DailyMetrics | undefined) => d ? { date: d.date, steps: d.steps ?? null, exerciseMinutes: d.exerciseMinutes ?? null, sleepHours: d.sleepHours ?? null, activeEnergy: d.activeEnergy ?? null, restingHeartRate: d.restingHeartRate ?? null } : null;
  return { configured: true as const, today: pick(days.find((d) => d.date === now.toISOString().slice(0, 10))), last7: days.slice(-7).map(pick), links: habitLinks() };
}
