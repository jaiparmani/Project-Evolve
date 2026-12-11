/**
 * Real-browser checks (headless Chromium). Skipped when the browser isn't
 * installed (npx playwright-core install --only-shell chromium).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { probeRuntime } from "../../src/delivery/runtime.ts";
import { parseJourneys, blockingJourneyFailures } from "../../src/delivery/browser.ts";
import { withJourneyResults, qaCheck } from "../../src/agents/qa.ts";

/** A habits-like app: the form adds an item to the list through the API. `broken` makes the script throw. */
function app(opts: { broken?: boolean; dropsItem?: boolean; inaccessible?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "browser-"));
  const input = opts.inaccessible ? '<input name="name">' : '<label>Habit <input name="name"></label>';
  const page = `<!doctype html><html lang="en"><head><title>Habits</title><base href="/app/"><style>button,a{display:inline-block;min-height:44px;min-width:44px}</style></head><body><nav><a href="tools/habits/">Habits</a></nav>
<form id="habit-form">${input}<button type="submit">Add</button></form><ul id="habit-list"></ul><p id="status"></p>
<script src="tools/habits.js"></script></body></html>`;
  const js = `${opts.broken ? "undefinedFunction();" : ""}
document.getElementById('habit-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = new FormData(e.target).get('name');
  const r = await fetch('api/habits', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) });
  const list = await r.json();
  document.getElementById('habit-list').innerHTML = list.map((h) => '<li>' + h.name + '</li>').join('');
  document.getElementById('status').textContent = 'Habit added';
});`;
  writeFileSync(join(dir, "server.js"), `
const http = require("http");
const habits = [];
const page = ${JSON.stringify(page)}, js = ${JSON.stringify(js)};
http.createServer((req, res) => {
  const u = req.url.split("?")[0];
  if (u === "/health") return res.end("ok");
  if (u === "/" || u === "/tools/habits/") { res.writeHead(200, {"content-type": "text/html"}); return res.end(page); }
  if (u === "/tools/habits.js") { res.writeHead(200, {"content-type": "text/javascript"}); return res.end(js); }
  if (u === "/api/habits" && req.method === "POST") {
    let b = ""; req.on("data", (c) => b += c); req.on("end", () => { if (!${!!opts.dropsItem}) habits.push(JSON.parse(b)); res.writeHead(201, {"content-type": "application/json"}); res.end(JSON.stringify(habits)); });
    return;
  }
  if (u === "/api/habits") { res.writeHead(200, {"content-type": "application/json"}); return res.end(JSON.stringify(habits)); }
  res.writeHead(404); res.end();
}).listen(process.env.PORT);`);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", type: "commonjs" }));
  return dir;
}

const journeys = parseJourneys([
  { name: "add a habit", criterion: "Users can add a habit", steps: [
    { goto: "/tools/habits/" }, { fill: "#habit-form input[name=name]", value: "Read 20 pages" },
    { click: "#habit-form button[type=submit]" }, { expectText: "Read 20 pages", in: "#habit-list" }, { expectText: "Habit added" }] },
  { name: "invented selector", steps: [{ goto: "/tools/habits/" }, { click: "#no-such-button" }, { expectText: "x" }] },
  { bogus: true },
]);

test("journeys parse: malformed ones are dropped", () => {
  assert.equal(journeys.length, 2);
  assert.deepEqual(parseJourneys("nope"), []);
});

test("a script that throws in the browser is a page problem", async (t) => {
  const p = await probeRuntime(app({ broken: true }), ["/", "/tools/habits/"]);
  if (!p.browser?.available) return t.skip(p.browser?.reason ?? "no browser");
  const probs = p.results.find((r) => r.path === "/tools/habits/")!.problems ?? [];
  assert.ok(probs.some((x) => /browser uncaught error: .*undefinedFunction/.test(x)), probs.join("\n"));
  const ok = await probeRuntime(app(), ["/", "/tools/habits/"]);
  assert.deepEqual(ok.results.find((r) => r.path === "/tools/habits/")!.problems ?? [], []);
});

test("accessibility: an unlabelled input is a page problem, so a change that adds one is blocked", async (t) => {
  const p = await probeRuntime(app({ inaccessible: true }), ["/tools/habits/"]);
  if (!p.browser?.available) return t.skip(p.browser?.reason ?? "no browser");
  assert.deepEqual(p.results[0].problems, ["browser accessibility: label (critical)"]);
});

test("journeys run in a real browser: a working flow passes, an invented selector is 'setup', not a blocker", async (t) => {
  const p = await probeRuntime(app(), [], { journeys });
  if (!p.browser?.available) return t.skip(p.browser?.reason ?? "no browser");
  const [add, invented] = p.journeys!;
  assert.equal(add.passed, true, JSON.stringify(add));
  assert.equal(invented.passed, false);
  assert.equal(invented.failure, "setup");
  assert.deepEqual(blockingJourneyFailures(p.journeys!), []);
  const v = withJourneyResults({ works: true, blockers: [], notes: "ok" }, p.journeys);
  assert.equal(qaCheck(v).passed, true);
});

test("a flow that doesn't do what the user expects fails the QA check with browser evidence", async (t) => {
  const p = await probeRuntime(app({ dropsItem: true }), [], { journeys: journeys.slice(0, 1) });
  if (!p.browser?.available) return t.skip(p.browser?.reason ?? "no browser");
  const [add] = p.journeys!;
  assert.equal(add.passed, false);
  assert.equal(add.failure, "assertion");
  const c = qaCheck(withJourneyResults({ works: true, blockers: [], notes: "" }, p.journeys));
  assert.equal(c.passed, false);
  assert.match(c.detail, /real browser/);
  assert.match(c.detail, /Read 20 pages/);
});
