/**
 * Real-browser evidence (headless Chromium via playwright-core), on top of the
 * HTTP runtime probe:
 *
 *  1. Page check (deterministic, no LLM): load each page and record uncaught
 *     JavaScript errors, console errors and failed same-origin requests — what
 *     no static check can see (a script that loads but throws).
 *     It also runs accessibility (axe-core, WCAG 2.x A/AA, serious and critical
 *     issues only) and performance checks (load over 3 s twice in a row, layout
 *     shift over 0.1). Problems are compared with the code before the change, so
 *     only new ones block.
 *  2. Journeys: short declarative user journeys (written by the QA agent) are run
 *     step by step. The browser, not the model, decides whether they pass.
 *
 * The app under test runs without the /app prefix (as the runtime probe starts
 * it) while its pages carry <base href="/app/">; requests to /app/* are rewritten
 * to /* the way the production proxy strips the mount.
 *
 * Built for a 512 MB host: the slim headless shell, one page at a time, closed
 * right after. If the browser can't be installed or launched, the check reports
 * itself unavailable and never blocks a delivery.
 */
import { execFile } from "child_process";
import { promisify } from "util";
import { existsSync } from "fs";
import { resolve } from "path";
import { childLogger } from "../core/logger.js";

const log = childLogger("browser");
const execFileAsync = promisify(execFile);

/** Where the browser is installed: inside the project, so a host build step can bake it in. */
export const BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH || resolve(process.cwd(), ".cache/ms-playwright");
process.env.PLAYWRIGHT_BROWSERS_PATH = BROWSERS_PATH;

export type Step =
  | { goto: string }
  | { fill: string; value: string }
  | { click: string }
  | { press: string; key: string }
  | { select: string; value: string }
  | { expectText: string; in?: string }
  | { expectVisible: string }
  | { expectCount: string; min: number };

export interface Journey { name: string; criterion?: string; steps: Step[] }
export interface JourneyResult {
  name: string; criterion?: string; passed: boolean;
  /** "assertion" (the app didn't do what the step expected) blocks; "setup" (a selector the journey invented isn't there) doesn't. */
  failure?: "assertion" | "setup" | "page_error";
  failedStep?: number; step?: string; error?: string; pageErrors: string[];
}
export interface BrowserPageResult { path: string; problems: string[] }
export interface BrowserRun<T> { available: boolean; reason?: string; results: T[] }

export function browserCheckEnabled(): boolean { return process.env.EVOLVE_BROWSER_CHECK !== "false"; }

type PW = typeof import("playwright-core");
type Browser = Awaited<ReturnType<PW["chromium"]["launch"]>>;
type Page = Awaited<ReturnType<Browser["newPage"]>>;

let installTried = false;
async function launch(): Promise<Browser> {
  const { chromium } = await import("playwright-core");
  const args = ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--no-zygote"];
  try {
    return await chromium.launch({ args, timeout: 30_000 });
  } catch (e) {
    if (installTried || !/Executable doesn't exist|install/i.test((e as Error).message)) throw e;
    installTried = true;
    log.info({ path: BROWSERS_PATH }, "Installing the headless browser (once per host)");
    const cli = resolve(process.cwd(), "node_modules/playwright-core/cli.js");
    if (!existsSync(cli)) throw e;
    await execFileAsync(process.execPath, [cli, "install", "--only-shell", "chromium"], { timeout: 300_000, env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: BROWSERS_PATH } });
    return chromium.launch({ args, timeout: 30_000 });
  }
}

async function withBrowser<T>(port: number, fn: (page: Page, errors: string[], failed: string[]) => Promise<T[]>): Promise<BrowserRun<T>> {
  if (!browserCheckEnabled()) return { available: false, reason: "EVOLVE_BROWSER_CHECK=false", results: [] };
  let browser: Browser | null = null;
  try {
    browser = await launch();
  } catch (e) {
    const reason = `browser unavailable: ${(e as Error).message.split("\n")[0].slice(0, 200)}`;
    log.warn({ reason }, "Skipping the browser check");
    return { available: false, reason, results: [] };
  }
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
    const origin = `http://127.0.0.1:${port}`;
    await context.route(`${origin}/app/**`, (route) => {
      const u = new URL(route.request().url());
      void route.continue({ url: `${origin}${u.pathname.replace(/^\/app(?=\/)/, "")}${u.search}` });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    const errors: string[] = [];
    const failed: string[] = [];
    page.on("pageerror", (err) => errors.push(`uncaught error: ${clean(err.message)}`));
    page.on("console", (m) => { if (m.type() === "error" && !/favicon/i.test(m.text()) && !/Failed to load resource/i.test(m.text())) errors.push(`console error: ${clean(m.text())}`); });
    page.on("response", (r) => {
      const u = new URL(r.url());
      if (u.origin === origin && r.status() >= 400 && !/favicon/i.test(u.pathname)) failed.push(`${r.request().method()} ${u.pathname.replace(/^\/app(?=\/)/, "")} → ${r.status()}`);
    });
    page.on("requestfailed", (r) => { const u = new URL(r.url()); if (u.origin === origin) failed.push(`${r.method()} ${u.pathname} failed`); });
    const results = await fn(page, errors, failed);
    await context.close();
    return { available: true, results };
  } catch (e) {
    return { available: false, reason: `browser check crashed: ${(e as Error).message.slice(0, 200)}`, results: [] };
  } finally {
    await browser.close().catch(() => undefined);
  }
}

/** Stable text for an error (no line:column, no ids) so the same error before and after a change compares equal. */
function clean(s: string): string {
  return s.replace(/:\d+:\d+/g, "").replace(/\s+/g, " ").trim().slice(0, 180);
}

const urlFor = (port: number, path: string) => `http://127.0.0.1:${port}/app${path.startsWith("/") ? path : `/${path}`}`;

/** Load each page the way a user would and record what breaks in the browser. */
export async function browserCheckPages(port: number, paths: string[]): Promise<BrowserRun<BrowserPageResult>> {
  return withBrowser(port, async (page, errors, failed) => {
    const out: BrowserPageResult[] = [];
    for (const p of paths) {
      errors.length = 0; failed.length = 0;
      try {
        await page.goto(urlFor(port, p), { waitUntil: "load", timeout: 15_000 });
        await page.waitForTimeout(400); // let DOMContentLoaded handlers and first fetches run
      } catch (e) { errors.push(`page did not load: ${clean((e as Error).message.split("\n")[0])}`); }
      const quality = errors.some((x) => x.startsWith("page did not load")) ? [] : await pageQuality(page, port, p);
      const problems = [...new Set([...errors.map((x) => `browser ${x}`), ...failed.map((x) => `browser request ${x}`), ...quality])];
      out.push({ path: p, problems: problems.slice(0, 12) });
    }
    return out;
  });
}

export function a11yEnabled(): boolean { return process.env.EVOLVE_A11Y_CHECK !== "false"; }
export const SLOW_LOAD_MS = 3_000;
export const MAX_LAYOUT_SHIFT = 0.1;
const AXE_PATH = resolve(process.cwd(), "node_modules/axe-core/axe.min.js");

/** Load time (ms) and cumulative layout shift of the page that is open. */
// Browser-side code as strings: this project compiles without the DOM types.
const MEASURE_JS = `new Promise((done) => {
  const nav = performance.getEntriesByType("navigation")[0];
  let cls = 0;
  try {
    new PerformanceObserver((list) => { for (const e of list.getEntries()) if (!e.hadRecentInput) cls += e.value; })
      .observe({ type: "layout-shift", buffered: true });
  } catch (e) {}
  setTimeout(() => done({ loadMs: nav ? Math.round(nav.loadEventEnd || nav.domContentLoadedEventEnd) : 0, cls: Math.round(cls * 1000) / 1000 }), 50);
})`;
const AXE_JS = `axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] }, resultTypes: ["violations"] })
  .then((r) => r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id + " (" + v.impact + ")"))`;

/** Load time (ms) and cumulative layout shift of the page that is open. */
const measure = (page: Page) => page.evaluate(MEASURE_JS) as Promise<{ loadMs: number; cls: number }>;

/**
 * Accessibility and performance problems on the page that is open, as stable
 * strings (no counts or timings) so the same issue before and after a change
 * compares equal.
 */
async function pageQuality(page: Page, port: number, path: string): Promise<string[]> {
  const out: string[] = [];
  try {
    let m = await measure(page);
    if (m.loadMs > SLOW_LOAD_MS) {
      // One slow load on a shared host is noise; two in a row is the page.
      await page.goto(urlFor(port, path), { waitUntil: "load", timeout: 15_000 });
      m = await measure(page);
    }
    if (m.loadMs > SLOW_LOAD_MS) out.push(`browser slow page load (over ${SLOW_LOAD_MS / 1000}s)`);
    if (m.cls > MAX_LAYOUT_SHIFT) out.push(`browser layout shift over ${MAX_LAYOUT_SHIFT}`);
  } catch { /* measuring is best effort */ }
  if (a11yEnabled() && existsSync(AXE_PATH)) {
    try {
      await page.addScriptTag({ path: AXE_PATH });
      const ids = await page.evaluate(AXE_JS) as string[];
      for (const id of ids.slice(0, 6)) out.push(`browser accessibility: ${id}`);
    } catch (e) { log.debug({ error: (e as Error).message }, "Accessibility check could not run"); }
  }
  return out;
}

const describeStep = (s: Step) => JSON.stringify(s).slice(0, 160);

/** Run user journeys. A step that acts on something missing is "setup" (the journey was wrong); a failed expectation or a page error is real. */
export async function runJourneys(port: number, journeys: Journey[], startPath = "/"): Promise<BrowserRun<JourneyResult>> {
  return withBrowser(port, async (page, errors) => {
    const out: JourneyResult[] = [];
    for (const j of journeys.slice(0, 4)) {
      errors.length = 0;
      const r: JourneyResult = { name: j.name, criterion: j.criterion, passed: true, pageErrors: [] };
      try { await page.goto(urlFor(port, startPath), { waitUntil: "load", timeout: 15_000 }); } catch { /* the first step may navigate */ }
      for (let i = 0; i < Math.min(j.steps.length, 15); i++) {
        const s = j.steps[i];
        try {
          if ("goto" in s) await page.goto(urlFor(port, s.goto), { waitUntil: "load", timeout: 15_000 });
          else if ("fill" in s) await page.fill(s.fill, s.value);
          else if ("click" in s) await page.click(s.click);
          else if ("press" in s) await page.press(s.press, s.key);
          else if ("select" in s) await page.selectOption(s.select, s.value);
          else if ("expectText" in s) await page.locator(s.in || "body").filter({ hasText: s.expectText }).first().waitFor({ state: "visible", timeout: 5_000 });
          else if ("expectVisible" in s) await page.locator(s.expectVisible).first().waitFor({ state: "visible", timeout: 5_000 });
          else if ("expectCount" in s) {
            const until = Date.now() + 5_000;
            let n = 0;
            while (Date.now() < until && (n = await page.locator(s.expectCount).count()) < s.min) await page.waitForTimeout(200);
            if (n < s.min) throw new Error(`found ${n} of "${s.expectCount}", expected at least ${s.min}`);
          }
          await page.waitForTimeout(150);
        } catch (e) {
          const isExpect = "expectText" in s || "expectVisible" in s || "expectCount" in s;
          const missingTarget = !isExpect && /waiting for|Timeout|No node found|strict mode/i.test((e as Error).message);
          Object.assign(r, { passed: false, failedStep: i + 1, step: describeStep(s), error: clean((e as Error).message.split("\n")[0]), failure: isExpect ? "assertion" : missingTarget ? "setup" : "assertion" });
          break;
        }
      }
      if (errors.length) { r.pageErrors = [...new Set(errors)].slice(0, 5); if (r.passed) Object.assign(r, { passed: false, failure: "page_error", error: r.pageErrors[0] }); }
      out.push(r);
    }
    return out;
  });
}

/** Journey failures that prove a user-facing problem (not a journey the agent got wrong). */
export function blockingJourneyFailures(results: JourneyResult[]): JourneyResult[] {
  return results.filter((r) => !r.passed && r.failure !== "setup");
}

/** Keep only well-formed steps from an agent's JSON. */
export function parseJourneys(raw: unknown): Journey[] {
  if (!Array.isArray(raw)) return [];
  const keys = ["goto", "fill", "click", "press", "select", "expectText", "expectVisible", "expectCount"];
  return raw.slice(0, 4).map((j) => {
    const o = (j ?? {}) as Record<string, unknown>;
    const steps = (Array.isArray(o.steps) ? o.steps : []).filter((s): s is Step => !!s && typeof s === "object" && keys.some((k) => typeof (s as Record<string, unknown>)[k] === "string"))
      .map((s) => ("expectCount" in s ? { ...s, min: Number((s as { min?: unknown }).min) || 1 } : s)).slice(0, 15);
    return { name: String(o.name ?? "journey").slice(0, 120), criterion: o.criterion ? String(o.criterion).slice(0, 300) : undefined, steps };
  }).filter((j) => j.steps.length > 0);
}
