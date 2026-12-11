/**
 * Project memory: lessons learned from failures, given to the engineer on
 * every build (builder.ts lessonRules, system_config `engineer_lessons`).
 *
 * The recovery agent proposes a general lesson when it diagnoses a failing
 * milestone. The lesson is only kept once that milestone then ships, so a
 * wrong diagnosis never becomes a standing rule. Newest first, at most 20.
 */
import { sqlite } from "../db/index.js";

const CANDIDATES = "lesson_candidates";
const LESSONS = "engineer_lessons";
export const MAX_LESSONS = 20;

function read<T>(key: string, d: T): T {
  try { const v = (sqlite.prepare("SELECT value FROM system_config WHERE key = ?").get(key) as { value: string } | undefined)?.value; return v ? JSON.parse(v) as T : d; } catch { return d; }
}
function write(key: string, v: unknown) {
  sqlite.prepare("INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .run(key, JSON.stringify(v), new Date().toISOString());
}
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** A lesson the recovery agent proposed for a milestone; kept only if the milestone ships. */
export function recordLessonCandidate(milestoneId: string, lesson: string | undefined) {
  const l = (lesson ?? "").replace(/\s+/g, " ").trim().slice(0, 400);
  if (l.length < 20) return;
  const c = read<Record<string, string>>(CANDIDATES, {});
  c[milestoneId] = l;
  const keys = Object.keys(c);
  for (const k of keys.slice(0, Math.max(0, keys.length - 50))) delete c[k];
  write(CANDIDATES, c);
}

/** The milestone shipped: its lesson (if any) becomes a standing rule. Returns the lesson added. */
export function promoteLesson(milestoneId: string): string | null {
  const c = read<Record<string, string>>(CANDIDATES, {});
  const lesson = c[milestoneId];
  if (!lesson) return null;
  delete c[milestoneId];
  write(CANDIDATES, c);
  const existing = read<unknown[]>(LESSONS, []).filter((x): x is string => typeof x === "string");
  if (existing.some((x) => norm(x) === norm(lesson))) return null;
  write(LESSONS, [lesson, ...existing].slice(0, MAX_LESSONS));
  return lesson;
}
