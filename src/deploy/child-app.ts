/**
 * Runs the evolving child app's own server inside this service and routes
 * /app/* to it, so features with a backend (its /api/*) work in production,
 * not just its static files.
 *
 * - Started at boot and by a deploy (build first: npm install + npm run build).
 * - Restarted if it exits unexpectedly; after too many crashes it stays down
 *   and /app answers 503 (never another page's HTML).
 * - Builds happen while the current version keeps serving; the swap takes
 *   about a second and requests wait through it.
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
/** startChildApp was called at least once: /app belongs to the child server, never to static files. */
let attempted = false;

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
      log.error({ crashes: crashes.length }, "Child app keeps crashing; leaving it stopped (/app answers 503)");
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
  attempted = true;
  const run = async (): Promise<ChildAppResult> => {
    lastAppDir = appDir;
    if (!existsSync(resolve(appDir, "package.json"))) return { ok: false, log: "No package.json in the app directory" };
    log.info({ reason }, "Starting child app");
    // Build FIRST, while the running app keeps serving: stopping it before a 1–2 minute
    // npm install + tsc left /app without a backend after every deploy and every boot.
    let buildFailed = false;
    if (!opts.skipBuild) {
      try { await build(appDir); } catch (e) {
        buildFailed = true;
        lastError = `build failed: ${(e as Error).message.slice(0, 500)}`;
        log.error({ error: lastError }, "Child app build failed");
        // Keep the version that is serving; a broken build must not take /app down.
        if (proc && ready) return { ok: false, log: `${lastError}; the previous version keeps serving ${MOUNT}/` };
        if (!entryFor(appDir)) return { ok: false, log: lastError };
      }
    }
    const entry = entryFor(appDir);
    if (!entry) { lastError = "no server entry (dist/server.js or server.js)"; return { ok: false, log: lastError }; }
    await stopProcess(); // the swap: about a second without a backend, and requests wait through it
    launch(appDir, entry);
    if (await healthy(30_000)) {
      ready = true;
      startedAt = new Date().toISOString();
      if (!opts.skipBuild && !buildFailed) crashes = [];
      log.info({ entry, port: port() }, "Child app is serving /app");
      return { ok: true, url: `${MOUNT}/`, log: `Child app running (${entry}) and serving ${MOUNT}/` };
    }
    lastError = "did not pass its health check within 30s";
    await stopProcess();
    return { ok: false, log: `Child app ${lastError}` };
  };
  const next = (starting ?? Promise.resolve(null)).catch(() => null).then(run);
  starting = next;
  void next.finally(() => { if (starting === next) starting = null; });
  return next;
}

/**
 * Boot: serve the last good build at once (it is usually there: built in the
 * host's build step or by the previous process), then rebuild in the background
 * from the current source and swap. Without a build, build first.
 */
export async function bootChildApp(appDir: string): Promise<ChildAppResult> {
  if (entryFor(appDir) && existsSync(resolve(appDir, "node_modules"))) {
    const fast = await startChildApp(appDir, "boot (last build)", { skipBuild: true });
    void startChildApp(appDir, "boot (rebuild from current source)").then((r) => log.info({ ok: r.ok }, r.log));
    if (fast.ok) return fast;
  }
  return startChildApp(appDir, "boot");
}

/** Wait until the child is serving, while a start or restart is under way. */
async function waitForReady(ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (!ready && Date.now() < until && (starting || restartTimer || proc)) await new Promise((r) => setTimeout(r, 200));
  return ready;
}

const STARTING_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="5"><title>Starting…</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,sans-serif;background:#111;color:#ddd}p{opacity:.8}</style></head>
<body><main><h1>Starting the app…</h1><p>This page refreshes by itself in a few seconds.</p></main></body></html>`;

/** The child isn't serving: say so with the right status and type, never with another page's HTML. */
function sendUnavailable(req: Request, res: Response): void {
  res.setHeader("Retry-After", "5");
  res.setHeader("Cache-Control", "no-store");
  const wantsHtml = /text\/html/.test(String(req.headers.accept ?? "")) && !/\.[a-z0-9]{1,5}$/i.test(req.path) && !req.path.startsWith("/api/");
  if (wantsHtml) { res.status(503).type("html").send(STARTING_PAGE); return; }
  res.status(503).json({ error: "The app is starting; try again in a few seconds" });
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
  if (!ready) {
    // Never started (EVOLVE_CHILD_SERVER=false, or tests): the static files are the app.
    if (!attempted) return next();
    // Starting, swapping or restarting: hold the request briefly rather than answer
    // with the wrong thing (unbuilt files, or the dashboard's HTML for a script).
    void waitForReady(25_000).then((ok) => (ok ? childAppProxy(req, res, next) : sendUnavailable(req, res)));
    return;
  }
  const headers = { ...forwardableHeaders(req.headers), host: `127.0.0.1:${port()}`, "x-forwarded-prefix": MOUNT, "x-forwarded-host": req.headers.host ?? "" };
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

/**
 * The app runs code the agents wrote: it never sees the owner's credentials.
 * The admin token (Authorization / x-admin-token) and the session cookie are
 * removed; the app's own cookies pass through.
 */
export function forwardableHeaders(h: http.IncomingHttpHeaders): http.IncomingHttpHeaders {
  const out: http.IncomingHttpHeaders = { ...h };
  delete out.authorization;
  delete out["x-admin-token"];
  if (typeof out.cookie === "string") {
    const kept = out.cookie.split(";").map((c) => c.trim()).filter((c) => c && !c.startsWith("evolve_owner="));
    if (kept.length) out.cookie = kept.join("; "); else delete out.cookie;
  }
  return out;
}
