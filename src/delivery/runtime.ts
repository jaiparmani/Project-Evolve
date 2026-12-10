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
import { browserCheckPages, browserCheckEnabled, runJourneys, type Journey, type JourneyResult } from "./browser.js";

export interface RuntimeResult {
  path: string; status: number | null; error?: string;
  /** Where a redirect led, if it did. */ finalPath?: string;
  /** Template placeholders left unfilled in the served page, e.g. "{{title}}". */ unfilled?: string[];
  /**
   * What a browser would hit on this page beyond the HTML: scripts or styles that
   * don't load, element ids the scripts look up that the page doesn't have, GET
   * APIs the scripts call that fail, a new page nothing links to. Stable strings,
   * so a problem that already existed before a change doesn't block it.
   */
  problems?: string[];
  /** What the page looks like to a user (trimmed), for the QA agent. */
  snapshot?: PageSnapshot;
}
export interface PageSnapshot {
  html: string;
  assets: Array<{ path: string; kind: "script" | "style"; status: number | null; contentType: string }>;
  scripts: Array<{ path: string; text: string }>;
  apis: Array<{ path: string; status: number | null; sample: string }>;
}
export interface RuntimeProbe {
  ran: boolean;
  /** Why it could not run (no server entry, did not start). */
  reason?: string;
  started: boolean;
  results: RuntimeResult[];
  /** Server stdout/stderr while probing (trimmed). */
  log: string;
  /** Whether the real-browser check ran (src/delivery/browser.ts), and why not. */
  browser?: { available: boolean; reason?: string };
  /** User journeys run in the browser, when asked for. */
  journeys?: JourneyResult[];
}

const MAX_PATHS = 8;
/** Pages linked from the home page's navigation are probed too (regressions elsewhere count). */
const MAX_TOTAL_PATHS = 16;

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

function request(port: number, path: string, timeoutMs: number, opts: { anyBody?: boolean } = {}): Promise<{ status: number | null; location?: string; body?: string; contentType?: string }> {
  return new Promise((r) => {
    const req = http.get({ host: "127.0.0.1", port, path, timeout: timeoutMs }, (res) => {
      const status = res.statusCode ?? null;
      const location = typeof res.headers.location === "string" ? res.headers.location : undefined;
      const contentType = String(res.headers["content-type"] ?? "");
      if (!opts.anyBody && !/text\/html/i.test(contentType)) { res.resume(); return r({ status, location, contentType }); }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => { if (body.length < MAX_BODY) body += c; });
      res.on("end", () => r({ status, location, body, contentType }));
      res.on("error", () => r({ status, location, body, contentType }));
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
export async function fetchPage(port: number, path: string, timeoutMs = 8000): Promise<RuntimeResult & { html?: string }> {
  const seen = new Set<string>();
  let cur = path;
  for (let hop = 0; hop <= 5; hop++) {
    if (seen.has(cur)) return { path, status: null, error: `redirect loop: ${[...seen, cur].join(" → ")}`, finalPath: cur };
    seen.add(cur);
    const { status, location, body } = await request(port, cur, timeoutMs);
    if (status === null) return { path, status, error: "no response", ...(cur !== path ? { finalPath: cur } : {}) };
    if (status < 300 || status >= 400 || !location) {
      const unfilled = status < 300 && body ? unfilledPlaceholders(body) : [];
      return { path, status, ...(cur !== path ? { finalPath: cur } : {}), ...(unfilled.length ? { unfilled } : {}), ...(status < 300 && body ? { html: body } : {}) };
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
export async function probeRuntime(dir: string, paths: string[], opts: { startMs?: number; journeys?: Journey[] } = {}): Promise<RuntimeProbe> {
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
    const pages: Array<RuntimeResult & { html?: string }> = [];
    for (const p of paths) pages.push(await fetchPage(port, p));
    // Also visit what the home page's navigation links to, so breaking another page counts.
    const home = pages.find((r) => r.path === "/");
    if (home?.html) {
      const extra = navLinks(home.html, home.finalPath ?? "/").filter((l) => !paths.includes(l));
      for (const l of extra.slice(0, Math.max(0, MAX_TOTAL_PATHS - paths.length))) pages.push(await fetchPage(port, l));
    }
    const linked = new Set<string>();
    for (const r of pages) if (r.html) for (const l of navLinks(r.html, r.finalPath ?? r.path, { allLinks: r.path === "/" })) linked.add(l);
    const results: RuntimeResult[] = [];
    for (const r of pages) {
      const { html, ...rest } = r;
      if (!html) { results.push(rest); continue; }
      const { problems, snapshot } = await inspectPage(port, r.finalPath ?? r.path, html);
      const where = r.finalPath ?? r.path;
      if (home?.html && where !== "/" && !linked.has(norm(where))) problems.push(`unlinked: no link to ${where} in the app's navigation or home page`);
      results.push({ ...rest, ...(problems.length ? { problems } : {}), snapshot });
    }
    // Real browser: JavaScript errors and failed requests no HTTP check can see.
    let browser: RuntimeProbe["browser"];
    const htmlPaths = results.filter((r) => r.snapshot).map((r) => r.finalPath ?? r.path);
    if (htmlPaths.length && browserCheckEnabled()) {
      const b = await browserCheckPages(port, htmlPaths);
      browser = { available: b.available, ...(b.reason ? { reason: b.reason } : {}) };
      for (const pr of b.results) {
        const r = results.find((x) => (x.finalPath ?? x.path) === pr.path);
        // An asset the HTTP check already reported as failing isn't reported twice.
        const assets = (r?.problems ?? []).filter((q) => /^(script|style) /.test(q)).map((q) => q.split(" ")[1].replace(/^\.?\//, ""));
        const extra = pr.problems.filter((p) => !assets.some((a) => a && p.includes(a)));
        if (r && extra.length) r.problems = [...(r.problems ?? []), ...extra];
      }
    }
    let journeys: JourneyResult[] | undefined;
    if (opts.journeys?.length) {
      const j = await runJourneys(port, opts.journeys);
      journeys = j.results;
      if (!browser) browser = { available: j.available, ...(j.reason ? { reason: j.reason } : {}) };
    }
    await new Promise((r) => setTimeout(r, 150)); // let the server flush its error log
    return { ran: true, started: true, results, log, ...(browser ? { browser } : {}), ...(journeys ? { journeys } : {}) };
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

const norm = (p: string) => (p.endsWith("/") ? p : `${p}/`).replace(/\/index\.html?\/$/, "/");

/** Resolve a URL found in a page to a path on the app's own server (without the /app mount), or null if it leaves the app. */
export function resolveAppUrl(url: string, pagePath: string, html: string): string | null {
  const u = url.trim();
  if (!u || /^(#|mailto:|tel:|javascript:|data:)/i.test(u)) return null;
  const baseHref = /<base\s+href=["']([^"']+)["']/i.exec(html)?.[1];
  const base = baseHref ?? `/app${pagePath}`;
  let next: URL;
  try { next = new URL(u, new URL(base, "http://app.local")); } catch { return null; }
  if (next.host !== "app.local") return null;
  return next.pathname.replace(/^\/app(?=\/|$)/, "") || "/";
}

/** Page links a user can reach: those inside <nav> (or every link, for the home page). */
export function navLinks(html: string, pagePath: string, opts: { allLinks?: boolean } = {}): string[] {
  const scope = opts.allLinks ? html : [...html.matchAll(/<nav[\s\S]*?<\/nav>/gi)].map((m) => m[0]).join("\n");
  const out = new Set<string>();
  for (const m of scope.matchAll(/<a\b[^>]*\bhref=["']([^"']+)["']/gi)) {
    const p = resolveAppUrl(m[1], pagePath, html);
    if (!p || /\.[a-z0-9]{2,5}$/i.test(p) && !/\.html?$/i.test(p)) continue;
    if (p.startsWith("/api/")) continue;
    out.add(norm(p));
  }
  return [...out];
}

/** Ids a script looks up (getElementById / querySelector("#x")) that it doesn't create itself. */
export function idsLookedUp(script: string): string[] {
  const ids = new Set<string>();
  for (const m of script.matchAll(/getElementById\(\s*['"`]([\w-]+)['"`]\s*\)|querySelector(?:All)?\(\s*['"`]#([\w-]+)['"`]\s*\)/g)) ids.add(m[1] ?? m[2]);
  return [...ids].filter((id) => {
    const created = new RegExp(`(\\.id\\s*=\\s*|\\bid=\\\\?["'\`]|setAttribute\\(\\s*['"]id['"]\\s*,\\s*)['"\`]?${id.replace(/[-]/g, "\\-")}\\b`);
    return !created.test(script);
  });
}

/** GET requests a script makes with a fixed URL and no options: safe to repeat. */
export function plainGetFetches(script: string): string[] {
  const out = new Set<string>();
  for (const m of script.matchAll(/fetch\(\s*(['"`])([^'"`$]+)\1\s*\)/g)) out.add(m[2]);
  return [...out];
}

const hasId = (html: string, id: string) => new RegExp(`\\bid\\s*=\\s*["']?${id.replace(/[-]/g, "\\-")}["'\\s>]`).test(html);

/** Load what the page loads, the way a browser would, and record what fails. */
async function inspectPage(port: number, pagePath: string, html: string): Promise<{ problems: string[]; snapshot: PageSnapshot }> {
  const problems: string[] = [];
  const snapshot: PageSnapshot = { html: html.slice(0, 6000), assets: [], scripts: [], apis: [] };
  const refs: Array<{ url: string; kind: "script" | "style" }> = [];
  for (const m of html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) refs.push({ url: m[1], kind: "script" });
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    if (!/\brel=["']?stylesheet/i.test(m[0])) continue;
    const href = /\bhref=["']([^"']+)["']/i.exec(m[0])?.[1];
    if (href) refs.push({ url: href, kind: "style" });
  }
  const seen = new Set<string>();
  for (const ref of refs) {
    const p = resolveAppUrl(ref.url, pagePath, html);
    if (!p || seen.has(p)) continue;
    seen.add(p);
    const res = await request(port, p, 8000, { anyBody: ref.kind === "script" });
    const contentType = res.contentType ?? "";
    snapshot.assets.push({ path: p, kind: ref.kind, status: res.status, contentType });
    const wrongType = ref.kind === "script" ? !/javascript|ecmascript/i.test(contentType) : !/text\/css/i.test(contentType);
    if (res.status === null || res.status >= 400) { problems.push(`${ref.kind} ${ref.url} → ${res.status ?? "no response"} (the browser can't load it, so the page doesn't work)`); continue; }
    if (res.status < 300 && wrongType) { problems.push(`${ref.kind} ${ref.url} served as "${contentType || "no type"}" (browsers refuse to run/apply it)`); continue; }
    if (ref.kind !== "script" || !res.body) continue;
    snapshot.scripts.push({ path: p, text: res.body.slice(0, 5000) });
    const missing = idsLookedUp(res.body).filter((id) => !hasId(html, id));
    if (missing.length) problems.push(`script ${ref.url} looks up element id(s) the page doesn't have: ${missing.slice(0, 6).map((i) => `#${i}`).join(", ")}`);
    for (const api of plainGetFetches(res.body).slice(0, 5)) {
      const ap = resolveAppUrl(api, pagePath, html);
      if (!ap) continue;
      const a = await request(port, ap, 8000, { anyBody: true });
      snapshot.apis.push({ path: ap, status: a.status, sample: (a.body ?? "").slice(0, 600) });
      if (a.status === null || a.status >= 400) problems.push(`script ${ref.url} requests ${api} (GET ${ap}) → ${a.status ?? "no response"}`);
    }
  }
  return { problems, snapshot };
}

/** Problem keys for a path; a key that existed before a change doesn't block it. */
export function problemKeys(r: RuntimeResult): string[] {
  const kind = breakage(r);
  return [...(kind && kind !== "page" ? [`${r.path} ${kind}`] : []), ...(r.problems ?? []).map((p) => `${r.path} ${p}`)];
}

/** How a path is broken, or null when it works. A path broken the same way before a change doesn't block it. */
export function breakage(r: RuntimeResult): "down" | "error" | "missing" | "unfilled" | "page" | null {
  if (r.status === null) return "down";
  if (r.status >= 500) return "error";
  if (r.status === 404 && !r.path.startsWith("/api/")) return "missing";
  if (r.unfilled?.length) return "unfilled";
  if (r.problems?.length) return "page";
  return null;
}

/** A path counts as broken when it errors (5xx / no answer), a page path is missing (404), or the page has unfilled placeholders. */
export function brokenPaths(probe: RuntimeProbe): RuntimeResult[] {
  return probe.results.filter((r) => breakage(r) !== null);
}
