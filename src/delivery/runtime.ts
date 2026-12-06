/**
 * Runtime evidence: start the built app the way production runs it and request
 * its pages. Compiling and passing unit tests is not delivery; the change must
 * work in the running app. Deterministic, no LLM call.
 *
 * The server's own stderr is captured, so a page that answers 500 comes back
 * with the error that caused it (e.g. ENOENT on a template tsc never copied).
 */
import { spawn } from "child_process";
import http from "http";
import { existsSync } from "fs";
import { resolve } from "path";
import { createServer } from "net";
import { childEnv } from "../core/child-env.js";

export interface RuntimeResult {
  path: string; status: number | null; error?: string;
  /** Where a redirect led, if it did. */ finalPath?: string;
  /** Template placeholders left unfilled in the served page, e.g. "{{title}}". */ unfilled?: string[];
}
export interface RuntimeProbe {
  ran: boolean;
  /** Why it could not run (no server entry, did not start). */
  reason?: string;
  started: boolean;
  results: RuntimeResult[];
  /** Server stdout/stderr while probing (trimmed). */
  log: string;
}

const MAX_PATHS = 8;

/**
 * Page paths a milestone talks about: "/tools/overview/", "/kanban" — taken from
 * its title, description and acceptance criteria. Always includes "/".
 */
export function pathsToProbe(texts: string[]): string[] {
  const out = new Set<string>(["/"]);
  for (const t of texts) {
    for (const m of t.matchAll(/(?:^|[\s"'`(])(\/(?:[a-z0-9][a-z0-9._~-]*\/?)+)(?=$|[\s"'`),.;])/gi)) {
      const p = m[1];
      if (/\.(ts|js|mjs|json|md|css|html?)$/i.test(p) && !/\.html?$/i.test(p)) continue; // file names, not routes
      if (/^\/(src|test|tests|dist|node_modules|opt|usr|tmp|var|private|home)\b/i.test(p)) continue;
      if (/:/.test(p)) continue;
      out.add(p);
      if (out.size >= MAX_PATHS) return [...out];
    }
  }
  return [...out];
}

async function freePort(): Promise<number> {
  return new Promise((r, j) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => r(p)); }); s.on("error", j); });
}

const MAX_BODY = 512_000;

function request(port: number, path: string, timeoutMs: number): Promise<{ status: number | null; location?: string; body?: string }> {
  return new Promise((r) => {
    const req = http.get({ host: "127.0.0.1", port, path, timeout: timeoutMs }, (res) => {
      const status = res.statusCode ?? null;
      const location = typeof res.headers.location === "string" ? res.headers.location : undefined;
      if (!/text\/html/i.test(String(res.headers["content-type"] ?? ""))) { res.resume(); return r({ status, location }); }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => { if (body.length < MAX_BODY) body += c; });
      res.on("end", () => r({ status, location, body }));
      res.on("error", () => r({ status, location, body }));
    });
    req.on("error", () => r({ status: null }));
    req.on("timeout", () => { req.destroy(); r({ status: null }); });
  });
}

async function get(port: number, path: string, timeoutMs = 8000): Promise<number | null> {
  return (await request(port, path, timeoutMs)).status;
}

/**
 * Request a page the way a browser would: follow redirects within the app (a
 * page that only redirects is judged by where it ends up). The app runs under
 * /app/, so a redirect to /app/x is followed as /x. Loops and too many hops fail.
 */
export async function fetchPage(port: number, path: string, timeoutMs = 8000): Promise<RuntimeResult> {
  const seen = new Set<string>();
  let cur = path;
  for (let hop = 0; hop <= 5; hop++) {
    if (seen.has(cur)) return { path, status: null, error: `redirect loop: ${[...seen, cur].join(" → ")}`, finalPath: cur };
    seen.add(cur);
    const { status, location, body } = await request(port, cur, timeoutMs);
    if (status === null) return { path, status, error: "no response", ...(cur !== path ? { finalPath: cur } : {}) };
    if (status < 300 || status >= 400 || !location) {
      const unfilled = status < 300 && body ? unfilledPlaceholders(body) : [];
      return { path, status, ...(cur !== path ? { finalPath: cur } : {}), ...(unfilled.length ? { unfilled } : {}) };
    }
    let next: URL;
    try { next = new URL(location, `http://127.0.0.1:${port}${cur}`); } catch { return { path, status, error: `bad redirect: ${location}` }; }
    const local = next.host === `127.0.0.1:${port}` || next.hostname === "localhost";
    if (!local) return { path, status, finalPath: location }; // leaves the app: judge the redirect itself
    cur = next.pathname.replace(/^\/app(?=\/)/, "") + next.search;
  }
  return { path, status: null, error: `too many redirects: ${[...seen].join(" → ")}` };
}

/** Start dist/server.js (or server.js) in dir and request each path. */
export async function probeRuntime(dir: string, paths: string[], opts: { startMs?: number } = {}): Promise<RuntimeProbe> {
  const entry = ["dist/server.js", "server.js"].find((f) => existsSync(resolve(dir, f)));
  if (!entry) return { ran: false, started: false, reason: "no server entry (dist/server.js or server.js)", results: [], log: "" };
  const port = await freePort();
  // As in production: under the /app mount (pages get <base href="/app/">), requested without the prefix.
  const child = spawn(process.execPath, [entry], { cwd: dir, env: childEnv({ PORT: String(port), BASE_PATH: "/app/", NODE_ENV: "production" }), stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  const keep = (b: Buffer) => { log = (log + b.toString()).slice(-12_000); };
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  let exited = false;
  child.on("exit", () => { exited = true; });
  try {
    const until = Date.now() + (opts.startMs ?? 20_000);
    let started = false;
    while (Date.now() < until && !exited) {
      if ((await get(port, "/health", 1500)) !== null || (await get(port, "/", 1500)) !== null) { started = true; break; }
      await new Promise((r) => setTimeout(r, 300));
    }
    if (!started) return { ran: true, started: false, reason: exited ? "the server exited on start" : "the server did not answer within the start timeout", results: [], log };
    const results: RuntimeResult[] = [];
    for (const p of paths) results.push(await fetchPage(port, p));
    await new Promise((r) => setTimeout(r, 150)); // let the server flush its error log
    return { ran: true, started: true, results, log };
  } finally {
    if (!exited) {
      child.kill("SIGTERM");
      setTimeout(() => { if (!exited) child.kill("SIGKILL"); }, 2000).unref();
    }
  }
}

/**
 * Template placeholders a page was served with ({{title}}, {{ user.name }}, <%= x %>):
 * the server rendered it without filling them in. Inside <script> they may be a
 * client-side template, so scripts are left out.
 */
export function unfilledPlaceholders(html: string): string[] {
  const visible = html.replace(/<script[\s\S]*?<\/script>/gi, "");
  const found = new Set<string>();
  for (const m of visible.matchAll(/\{\{\{?\s*[\w.$-]+\s*\}?\}\}|<%=?\s*[\w.$-]+\s*%>/g)) {
    found.add(m[0]);
    if (found.size >= 5) break;
  }
  return [...found];
}

/** How a path is broken, or null when it works. A path broken the same way before a change doesn't block it. */
export function breakage(r: RuntimeResult): "down" | "error" | "missing" | "unfilled" | null {
  if (r.status === null) return "down";
  if (r.status >= 500) return "error";
  if (r.status === 404 && !r.path.startsWith("/api/")) return "missing";
  if (r.unfilled?.length) return "unfilled";
  return null;
}

/** A path counts as broken when it errors (5xx / no answer), a page path is missing (404), or the page has unfilled placeholders. */
export function brokenPaths(probe: RuntimeProbe): RuntimeResult[] {
  return probe.results.filter((r) => breakage(r) !== null);
}
