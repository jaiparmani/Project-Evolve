/**
 * Runs the evolving child app's own server inside this service and routes
 * /app/* to it, so features with a backend (its /api/*) work in production,
 * not just its static files.
 *
 * - Started at boot and by a deploy (build first: npm install + npm run build).
 * - Restarted if it exits unexpectedly; after too many crashes it stays down
 *   and /app falls back to static files.
 * - The child gets BASE_PATH=/app/ so its pages carry <base href="/app/"> and
 *   their relative URLs (api/..., todos/...) resolve under the mount point.
 * - It runs with the same secret-free environment as every other child process.
 */
import { spawn, exec, type ChildProcess } from "child_process";
import { promisify } from "util";
import http from "http";
import { existsSync, readFileSync } from "fs";
import { resolve } from "path";
import type { Request, Response, NextFunction } from "express";
import { config } from "../core/config.js";
import { childLogger } from "../core/logger.js";
import { childEnv } from "../core/child-env.js";

const execAsync = promisify(exec);
const log = childLogger("child-app");

export const MOUNT = "/app";
const MAX_RESTARTS = 5;
const RESTART_WINDOW_MS = 10 * 60_000;

let proc: ChildProcess | null = null;
let ready = false;
let stopping = false;
let starting: Promise<ChildAppResult> | null = null;
let crashes: number[] = [];
let startedAt: string | null = null;
let lastError: string | null = null;
let lastAppDir: string | null = null;
let restartTimer: ReturnType<typeof setTimeout> | null = null;

export interface ChildAppResult { ok: boolean; url?: string; log: string }

function port(): number { return config.deploy.port; }

/** The server entry to run, after a build: dist/server.js, else server.js. */
function entryFor(appDir: string): string | null {
  for (const f of ["dist/server.js", "server.js"]) if (existsSync(resolve(appDir, f))) return f;
  return null;
}

async function build(appDir: string): Promise<void> {
  // --include=dev: this service runs with NODE_ENV=production, which would skip typescript.
  await execAsync("npm install --include=dev --ignore-scripts --no-audit --no-fund", { cwd: appDir, timeout: 180_000, env: childEnv() });
  const pkg = JSON.parse(readFileSync(resolve(appDir, "package.json"), "utf-8")) as { scripts?: Record<string, string> };
  if (pkg.scripts?.build) await execAsync("npm run build", { cwd: appDir, timeout: 180_000, env: childEnv() });
}

async function healthy(timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (!proc) return false;
    const ok = await new Promise<boolean>((r) => {
      const req = http.get({ host: "127.0.0.1", port: port(), path: "/health", timeout: 2000 }, (res) => { res.resume(); r((res.statusCode ?? 500) < 400); });
      req.on("error", () => r(false));
      req.on("timeout", () => { req.destroy(); r(false); });
    });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function stopProcess(): Promise<void> {
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  const p = proc;
  if (!p) return;
  stopping = true;
  ready = false;
  await new Promise<void>((r) => {
    const t = setTimeout(() => { try { p.kill("SIGKILL"); } catch { /* gone */ } r(); }, 5000);
    p.once("exit", () => { clearTimeout(t); r(); });
    try { p.kill("SIGTERM"); } catch { clearTimeout(t); r(); }
  });
  proc = null;
  stopping = false;
}

function launch(appDir: string, entry: string): void {
  const child = spawn(process.execPath, [entry], {
    cwd: appDir,
    env: childEnv({ PORT: String(port()), BASE_PATH: `${MOUNT}/`, NODE_ENV: "production" }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc = child;
  const relay = (level: "info" | "warn") => (chunk: Buffer) => {
    for (const line of chunk.toString().split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 20)) log[level]({ child: line.slice(0, 300) }, "child app");
  };
  child.stdout?.on("data", relay("info"));
  child.stderr?.on("data", relay("warn"));
  child.on("exit", (code, signal) => {
    if (proc === child) { proc = null; ready = false; }
    if (stopping) return;
    lastError = `exited (code ${code ?? "none"}${signal ? `, ${signal}` : ""})`;
    const now = Date.now();
    crashes = crashes.filter((t) => now - t < RESTART_WINDOW_MS).concat(now);
    if (crashes.length > MAX_RESTARTS) {
      log.error({ crashes: crashes.length }, "Child app keeps crashing; leaving it stopped (/app serves static files)");
      return;
    }
    log.warn({ code, signal }, "Child app exited; restarting in 5s");
    restartTimer = setTimeout(() => { restartTimer = null; void startChildApp(lastAppDir ?? appDir, "restart after exit", { skipBuild: true }); }, 5000);
    restartTimer.unref?.();
  });
}

/**
 * (Re)build and (re)start the child app. Calls are serialised; a call made
 * while one is in progress waits for it and then runs, so the newest code wins.
 */
export function startChildApp(appDir: string, reason: string, opts: { skipBuild?: boolean } = {}): Promise<ChildAppResult> {
  const run = async (): Promise<ChildAppResult> => {
    lastAppDir = appDir;
    if (!existsSync(resolve(appDir, "package.json"))) return { ok: false, log: "No package.json in the app directory" };
    log.info({ reason }, "Starting child app");
    await stopProcess();
    try {
      if (!opts.skipBuild) await build(appDir);
    } catch (e) {
      lastError = `build failed: ${(e as Error).message.slice(0, 500)}`;
      log.error({ error: lastError }, "Child app build failed");
      // An earlier build may still be runnable; try it rather than leaving /app without a backend.
      if (!entryFor(appDir)) return { ok: false, log: lastError };
    }
    const entry = entryFor(appDir);
    if (!entry) { lastError = "no server entry (dist/server.js or server.js)"; return { ok: false, log: lastError }; }
    launch(appDir, entry);
    if (await healthy(30_000)) {
      ready = true;
      startedAt = new Date().toISOString();
      if (!opts.skipBuild) crashes = [];
      log.info({ entry, port: port() }, "Child app is serving /app");
      return { ok: true, url: `${MOUNT}/`, log: `Child app running (${entry}) and serving ${MOUNT}/` };
    }
    lastError = "did not pass its health check within 30s";
    await stopProcess();
    return { ok: false, log: `Child app ${lastError}; ${MOUNT} serves static files` };
  };
  const next = (starting ?? Promise.resolve(null)).catch(() => null).then(run);
  starting = next;
  void next.finally(() => { if (starting === next) starting = null; });
  return next;
}

export async function stopChildApp(): Promise<void> { await stopProcess(); }

export function childAppStatus() {
  return { running: ready, port: port(), startedAt, lastError, recentCrashes: crashes.length, mount: `${MOUNT}/` };
}

/**
 * Express middleware for /app: forwards the request to the child server when it
 * is up; otherwise falls through (to the static files). Mount it before any body
 * parser, so the request body is streamed through untouched.
 */
export function childAppProxy(req: Request, res: Response, next: NextFunction): void {
  // Pages use relative URLs, so /app must be /app/.
  if (req.originalUrl === MOUNT || req.originalUrl.startsWith(`${MOUNT}?`)) {
    res.redirect(301, `${MOUNT}/${req.originalUrl.slice(MOUNT.length)}`);
    return;
  }
  if (!ready) return next();
  const headers = { ...req.headers, host: `127.0.0.1:${port()}`, "x-forwarded-prefix": MOUNT, "x-forwarded-host": req.headers.host ?? "" };
  const upstream = http.request({ host: "127.0.0.1", port: port(), method: req.method, path: req.url || "/", headers }, (up) => {
    res.writeHead(up.statusCode ?? 502, up.headers);
    up.pipe(res);
  });
  upstream.setTimeout(60_000, () => upstream.destroy(new Error("child app timed out")));
  upstream.on("error", (e) => {
    log.warn({ error: e.message, path: req.originalUrl }, "Child app request failed");
    if (!res.headersSent) res.status(502).json({ error: "The app is restarting; try again in a moment" });
    else res.destroy();
  });
  req.pipe(upstream);
}
