/**
 * Cached, deterministic project context for the planner and engineer: the
 * file tree, scripts, dependencies, the test convention, and a short outline
 * of each source file. Rebuilt only for files whose size/mtime changed, and
 * stored in system_config, so an hourly iteration never re-reads the codebase.
 */
import { readdirSync, readFileSync, statSync, existsSync } from "fs";
import { resolve, relative } from "path";
import { createHash } from "crypto";
import { sqlite } from "../db/index.js";

interface FileEntry { path: string; size: number; mtime: number; outline: string }
interface CachedIndex { key: string; files: FileEntry[] }

const SKIP = new Set(["node_modules", "dist", "build", "coverage", ".git", "worktrees"]);
const CACHE_KEY = "delivery_repo_index";

function walk(dir: string, base: string, out: string[], depth = 0) {
  if (depth > 6) return;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith(".") || SKIP.has(e.name)) continue;
    const full = resolve(dir, e.name);
    if (e.isDirectory()) walk(full, base, out, depth + 1);
    else out.push(relative(base, full));
  }
}

function outlineOf(content: string): string {
  return content.split("\n")
    .filter((l) => /^\s*(export\s|function\s+\w+|class\s+\w+|(app|router)\.(get|post|put|patch|delete|use)\(|<(section|nav|main|header|form|h1|h2)\b|<script|test\(|describe\()/.test(l))
    .map((l) => l.trim().slice(0, 120))
    .slice(0, 25)
    .join("\n");
}

export interface RepoContext {
  files: Array<{ path: string; size: number }>;
  scripts: Record<string, string>;
  dependencies: string[];
  testConvention: string;
  outline: string;
  /** Changes whenever any file's size or mtime does. */
  key: string;
}

export const TEST_CONVENTION =
  "Tests are Node's built-in runner: files named test/<area>.test.mjs using `import { test } from \"node:test\"` and `node:assert/strict`. " +
  "`npm test` compiles TypeScript (tsc → dist/) and then runs every test/**/*.test.mjs. To test HTTP behaviour, " +
  "`import { startServer } from \"./helpers/server.mjs\"` (starts dist/server.js on a free port; returns { base, stop }). " +
  "Only use packages already in package.json, or Node built-ins.";

export function repoContext(appDir: string): RepoContext {
  const paths: string[] = [];
  if (existsSync(appDir)) walk(appDir, appDir, paths);
  paths.sort();
  const stats = paths.map((p) => { try { const s = statSync(resolve(appDir, p)); return { path: p, size: s.size, mtime: Math.floor(s.mtimeMs) }; } catch { return { path: p, size: 0, mtime: 0 }; } });
  const key = createHash("sha256").update(stats.map((s) => `${s.path}:${s.size}:${s.mtime}`).join("\n")).digest("hex").slice(0, 16);

  let cached: CachedIndex | null = null;
  try { const raw = (sqlite.prepare("SELECT value FROM system_config WHERE key = ?").get(CACHE_KEY) as { value: string } | undefined)?.value; cached = raw ? JSON.parse(raw) : null; } catch { cached = null; }
  const prev = new Map((cached?.files ?? []).map((f) => [f.path, f]));

  const files: FileEntry[] = stats.map((s) => {
    const old = prev.get(s.path);
    if (old && old.size === s.size && old.mtime === s.mtime) return old; // incremental: unchanged file, reuse outline
    let outline = "";
    if (/\.([cm]?[jt]sx?|html?)$/.test(s.path) && s.size < 300_000) {
      try { outline = outlineOf(readFileSync(resolve(appDir, s.path), "utf-8")); } catch { /* unreadable */ }
    }
    return { ...s, outline };
  });
  if (!cached || cached.key !== key) {
    sqlite.prepare("INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .run(CACHE_KEY, JSON.stringify({ key, files }), new Date().toISOString());
  }

  let pkg: { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } = {};
  try { pkg = JSON.parse(readFileSync(resolve(appDir, "package.json"), "utf-8")); } catch { /* no package.json */ }
  const outline = files.filter((f) => f.outline).map((f) => `--- ${f.path} ---\n${f.outline}`).join("\n").slice(0, 9000);
  return {
    files: files.map((f) => ({ path: f.path, size: f.size })),
    scripts: pkg.scripts ?? {},
    dependencies: Object.keys({ ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) }),
    testConvention: TEST_CONVENTION,
    outline,
    key,
  };
}
