/**
 * How the owner uses the app, from the requests that pass the /app proxy:
 * page views and actions (API writes) per area per day. Counts only: no
 * content, no timestamps beyond the day, nothing personal. The PM agent and
 * the unused-feature review read it.
 */
import type { Request, Response, NextFunction } from "express";
import { sqlite } from "../db/index.js";

/** The part of the app a request belongs to: "home", a tool name, or null for assets. */
export function areaOf(method: string, path: string, accept = ""): { area: string; kind: "view" | "action" } | null {
  const p = path.split("?")[0].replace(/\/+$/, "/") || "/";
  const api = /^\/api\/([\w-]+)/.exec(p);
  if (api) return method === "GET" || method === "HEAD" ? null : { area: api[1].toLowerCase(), kind: "action" };
  if (method !== "GET" || !/text\/html/.test(accept)) return null;
  if (/\.[a-z0-9]+$/i.test(p)) return null;
  if (p === "/") return { area: "home", kind: "view" };
  const tool = /^\/(?:tools\/)?([\w-]+)\//.exec(p.endsWith("/") ? p : `${p}/`);
  return tool ? { area: tool[1].toLowerCase(), kind: "view" } : null;
}

export function recordUsage(area: string, kind: "view" | "action", day = new Date().toISOString().slice(0, 10)) {
  sqlite.prepare(`INSERT INTO app_usage (day, area, views, actions) VALUES (?, ?, ?, ?)
    ON CONFLICT(day, area) DO UPDATE SET views = views + excluded.views, actions = actions + excluded.actions`)
    .run(day, area.slice(0, 40), kind === "view" ? 1 : 0, kind === "action" ? 1 : 0);
}

/** Express middleware in front of the /app proxy. Never blocks or fails a request. */
export function usageTracker(req: Request, _res: Response, next: NextFunction) {
  try {
    const a = areaOf(req.method, req.path, String(req.headers.accept || ""));
    if (a) recordUsage(a.area, a.kind);
  } catch { /* counting is best effort */ }
  next();
}

export interface AreaUsage { area: string; views: number; actions: number; activeDays: number; lastUsed: string | null }

/** Usage per area over the last `days` days, most used first. */
export function usageSummary(days = 30, now = new Date()): AreaUsage[] {
  const since = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  return sqlite.prepare(`SELECT area, sum(views) AS views, sum(actions) AS actions, count(*) AS activeDays, max(day) AS lastUsed
    FROM app_usage WHERE day > ? GROUP BY area ORDER BY sum(views) + 2 * sum(actions) DESC`).all(since) as AreaUsage[];
}

/** Days in the window on which the app was opened at all. */
export function activeDays(days = 30, now = new Date()): number {
  const since = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  return (sqlite.prepare("SELECT count(DISTINCT day) AS n FROM app_usage WHERE day > ?").get(since) as { n: number }).n;
}
