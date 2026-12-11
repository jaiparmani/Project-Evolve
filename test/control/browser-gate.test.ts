/**
 * The runtime gate must catch what a browser would hit, not only page status:
 * scripts that 404 (the Dec 2026 "/tools/:tool/ swallows /tools/x.js" bug),
 * scripts looking up ids the page lacks, GET APIs that fail, unlinked pages.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { probeRuntime, problemKeys, idsLookedUp, plainGetFetches, resolveAppUrl, navLinks } from "../../src/delivery/runtime.ts";
import { verifyChange } from "../../src/delivery/verify.ts";
import { qaCheck, describeServedApp } from "../../src/agents/qa.ts";

/** A tiny app (no deps) served like the child app: pages get <base href="/app/">. */
function fixtureApp(opts: { swallowAssets: boolean; linkHabits: boolean; wrongId?: boolean; brokenApi?: boolean }): string {
  const dir = mkdtempSync(join(tmpdir(), "gate-"));
  const page = (body: string) => `<!doctype html><html lang="en"><head><title>App</title><base href="/app/"><style>a{display:inline-block;min-height:44px;min-width:44px}</style><link rel="stylesheet" href="styles/app.css"></head><body><nav><a href="tools/overview/">Overview</a>${opts.linkHabits ? '<a href="tools/habits/">Habits</a>' : ""}</nav>${body}</body></html>`;
  const files: Record<string, { type: string; body: string }> = {
    "/": { type: "text/html", body: page("<h1>Home</h1>") },
    "/tools/overview/": { type: "text/html", body: page("<h1>Overview</h1>") },
    "/tools/habits/": { type: "text/html", body: page(`<form id="${opts.wrongId ? "habit-form-x" : "habit-form"}"></form><ul id="list"></ul><script src="tools/habits.js"></script>`) },
    "/tools/habits.js": { type: "text/javascript", body: `const f = document.getElementById('habit-form'); const li = document.createElement('li'); li.id = 'made'; document.getElementById('made'); fetch('api/habits').then(r => r.json()); fetch('api/habits', { method: 'POST' });` },
    "/styles/app.css": { type: "text/css", body: "body{}" },
    "/api/habits": { type: "application/json", body: "[]" },
    "/health": { type: "application/json", body: "{}" },
  };
  writeFileSync(join(dir, "server.js"), `
const http = require("http");
const files = ${JSON.stringify(files)};
http.createServer((req, res) => {
  const u = req.url.split("?")[0];
  if (${opts.swallowAssets} && /^\\/tools\\/[^/]+$/.test(u) && u.endsWith(".js")) { res.writeHead(404, {"content-type": "text/html"}); return res.end("Not Found"); }
  if (${!!opts.brokenApi} && u === "/api/habits") { res.writeHead(500, {"content-type": "application/json"}); return res.end("{}"); }
  const f = files[u];
  if (!f) { res.writeHead(404, {"content-type": "text/html"}); return res.end("Not Found"); }
  res.writeHead(200, {"content-type": f.type}); res.end(f.body);
}).listen(process.env.PORT);`);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", type: "commonjs" }));
  return dir;
}

test("helpers: id lookups, plain GET fetches, URL resolution, nav links", () => {
  assert.deepEqual(idsLookedUp(`document.getElementById('a'); document.querySelector("#b"); const x = document.createElement('i'); x.id = 'c'; document.getElementById('c');`), ["a", "b"]);
  assert.deepEqual(plainGetFetches(`fetch('api/x'); fetch("api/y", {method:'POST'}); fetch(\`api/\${id}\`)`), ["api/x"]);
  assert.equal(resolveAppUrl("tools/a.js", "/tools/a/", '<base href="/app/">'), "/tools/a.js");
  assert.equal(resolveAppUrl("a.js", "/tools/a/", ""), "/tools/a/a.js");
  assert.equal(resolveAppUrl("https://cdn.example.com/x.js", "/", ""), null);
  assert.deepEqual(navLinks('<base href="/app/"><nav><a href="tools/h/">H</a><a href="#top">t</a></nav><a href="tools/z/">z</a>', "/x/"), ["/tools/h/"]);
});

test("a page whose script 404s fails the gate; fixing it passes", async () => {
  const broken = await probeRuntime(fixtureApp({ swallowAssets: true, linkHabits: true }), ["/", "/tools/habits/"]);
  assert.ok(broken.started);
  const habits = broken.results.find((r) => r.path === "/tools/habits/")!;
  assert.equal(habits.status, 200);
  assert.ok(habits.problems?.some((p) => p.includes("tools/habits.js → 404")), JSON.stringify(habits.problems));

  const fixed = await probeRuntime(fixtureApp({ swallowAssets: false, linkHabits: true }), ["/", "/tools/habits/"]);
  const ok = fixed.results.find((r) => r.path === "/tools/habits/")!;
  assert.deepEqual(ok.problems ?? [], []);
  assert.equal(ok.snapshot?.apis[0]?.path, "/api/habits");
  assert.equal(ok.snapshot?.apis[0]?.status, 200);
  // The nav link from "/" is crawled too.
  assert.ok(fixed.results.some((r) => r.path === "/tools/overview/"));
});

test("missing ids, failing GET APIs and unlinked pages are problems", async () => {
  const p = await probeRuntime(fixtureApp({ swallowAssets: false, linkHabits: false, wrongId: true, brokenApi: true }), ["/", "/tools/habits/"]);
  const probs = p.results.find((r) => r.path === "/tools/habits/")!.problems ?? [];
  assert.ok(probs.some((x) => x.includes("#habit-form")), probs.join("\n"));
  assert.ok(probs.some((x) => x.includes("GET /api/habits") && x.includes("500")), probs.join("\n"));
  assert.ok(probs.some((x) => x.startsWith("unlinked")), probs.join("\n"));
});

test("verifyChange blocks new browser breakage but not pre-existing breakage", async () => {
  const brokenApp = fixtureApp({ swallowAssets: true, linkHabits: true });
  const fixedApp = fixtureApp({ swallowAssets: false, linkHabits: true });
  const broken = await probeRuntime(brokenApp, ["/", "/tools/habits/"]);
  const fixed = await probeRuntime(fixedApp, ["/", "/tools/habits/"]);
  const diff = { files: [{ path: "src/a.ts", kind: "source" }], sourceFiles: ["src/a.ts"], testFiles: ["test/a.test.mjs"], sourceLines: 40, substantive: true, testCasesAdded: 1, testNames: [], patch: "+habits" } as never;
  const pass = { passed: true, output: "ℹ tests 3\nℹ pass 3\nℹ fail 0", ran: true };
  const checks = { testCheck: pass, typescriptCheck: pass, buildCheck: pass } as never;
  const base = { testCheck: { ...pass, output: "ℹ tests 2\nℹ pass 2\nℹ fail 0" }, typescriptCheck: pass, buildCheck: pass } as never;
  const gate = (runtime: typeof broken, baselineRuntime: typeof broken) =>
    verifyChange({ diff, checks, baseline: base, plannedFiles: ["src/a.ts"], goalTexts: ["habits"], runtime, baselineRuntime }).checks.find((c) => c.id === "runtime")!;
  const introduced = gate(broken, fixed);
  assert.equal(introduced.passed, false);
  assert.match(introduced.detail, /habits\.js → 404/);
  assert.equal(gate(broken, broken).passed, true, "already broken before the change: does not block");
  assert.equal(gate(fixed, broken).passed, true);
  assert.ok(problemKeys(broken.results.find((r) => r.path === "/tools/habits/")!).length > 0);
});

test("QA verdict becomes a check; served app description includes scripts and APIs", async () => {
  const fixed = await probeRuntime(fixtureApp({ swallowAssets: false, linkHabits: true }), ["/", "/tools/habits/"]);
  const text = describeServedApp(fixed, ["/tools/habits/"]);
  assert.match(text, /PAGE \/tools\/habits\//);
  assert.match(text, /Script \/tools\/habits\.js/);
  assert.match(text, /API GET \/api\/habits → 200/);
  assert.equal(qaCheck({ works: true, blockers: [], notes: "ok" }).passed, true);
  const bad = qaCheck({ works: false, blockers: [{ journey: "add a habit", problem: "button does nothing", evidence: "habits.js → 404", fix: "serve it" }], notes: "" });
  assert.equal(bad.passed, false);
  assert.match(bad.detail, /Evidence: habits\.js → 404/);
});
