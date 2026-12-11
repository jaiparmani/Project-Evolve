/** The product loop: usage counts, decision briefs (approve applies, skip doesn't), analyst, model routing, PM agent, monthly report. */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setupEnv, FakeGateway, okReply } from "./helpers.ts";

setupEnv({ EVOLVE_ADMIN_TOKEN: "tok-123", RENDER_EXTERNAL_URL: "https://evolve.example", EVOLVE_MAX_REQUESTS_PER_CYCLE: "20" });
const gw = new FakeGateway();
let U: typeof import("../../src/product/usage.ts");
let D: typeof import("../../src/product/decisions.ts");
let L: typeof import("../../src/product/loop.ts");
let sqlite: typeof import("../../src/db/index.ts").sqlite;
before(async () => {
  await gw.start();
  ({ sqlite } = await import("../../src/db/index.ts"));
  U = await import("../../src/product/usage.ts"); D = await import("../../src/product/decisions.ts"); L = await import("../../src/product/loop.ts");
});
after(() => gw.stop());
beforeEach(() => { gw.reset(); sqlite.exec("DELETE FROM app_usage; DELETE FROM decisions; DELETE FROM features; DELETE FROM eval_results; DELETE FROM system_config; DELETE FROM llm_calls; DELETE FROM delivery_iterations;"); });

const now = new Date("2026-12-31T12:00:00Z");
const day = (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString().slice(0, 10);

test("usage: pages and saves are counted per area; assets and reads are not", () => {
  assert.deepEqual(U.areaOf("GET", "/tools/habits/", "text/html"), { area: "habits", kind: "view" });
  assert.deepEqual(U.areaOf("GET", "/", "text/html,*/*"), { area: "home", kind: "view" });
  assert.deepEqual(U.areaOf("POST", "/api/habits/abc/toggle"), { area: "habits", kind: "action" });
  assert.equal(U.areaOf("GET", "/api/habits"), null);
  assert.equal(U.areaOf("GET", "/tools/habits.js", "*/*"), null);
  assert.equal(U.areaOf("GET", "/styles/app.css", "text/css"), null);
  U.recordUsage("habits", "view", day(0)); U.recordUsage("habits", "action", day(0)); U.recordUsage("habits", "view", day(1));
  assert.deepEqual(U.usageSummary(30, now), [{ area: "habits", views: 2, actions: 1, activeDays: 2, lastUsed: day(0) }]);
});

test("decisions: duplicates are dropped; approve applies a feature once; skip applies nothing; links are signed", async () => {
  const d = D.proposeDecision({ kind: "feature", source: "pm-agent", title: "Weekly habit review", brief: "b", payload: { description: "Review habits weekly", acceptance: ["a", "b"], valueScore: 72 } }, now)!;
  assert.equal(D.proposeDecision({ kind: "feature", source: "pm-agent", title: "weekly habit review!", brief: "b" }, now), null);
  assert.match(D.decisionLink(d.id), new RegExp(`^https://evolve.example/decide/${d.id}\\?sig=[\\w-]{32}$`));
  assert.equal(D.validDecisionSig(d.id, D.signDecision(d.id)), true);
  assert.equal(D.validDecisionSig(d.id, "x".repeat(32)), false);
  const r = await D.decide(d.id, "approve", now);
  assert.equal(r.message, "Added to the backlog: Weekly habit review");
  assert.equal((sqlite.prepare("SELECT value_score FROM features WHERE title = 'Weekly habit review'").get() as { value_score: number }).value_score, 72);
  assert.equal((await D.decide(d.id, "approve", now)).message, "Already approved");
  const s = D.proposeDecision({ kind: "retire", source: "analyst", title: "Retire pomodoro?", brief: "b", payload: { area: "pomodoro" } }, now)!;
  await D.decide(s.id, "skip", now);
  assert.equal((sqlite.prepare("SELECT count(*) AS n FROM features").get() as { n: number }).n, 1, "skip created nothing");
  assert.match(D.decisionText(D.getDecision(d.id)!), /Decision needed: Weekly habit review/);
});

test("model decisions only switch to free models", async () => {
  const bad = D.proposeDecision({ kind: "model", source: "evals", title: "Switch review to paid", brief: "b", payload: { task: "review", model: "openai/gpt-5", from: null } }, now)!;
  assert.equal((await D.decide(bad.id, "approve", now)).ok, false);
  assert.equal(D.getDecision(bad.id)!.status, "pending");
});

test("analyst: an area unused for 3 weeks while the app was in use is proposed for retirement; nothing when use is thin", () => {
  for (let i = 0; i < 25; i++) U.recordUsage("habits", "view", day(i));
  U.recordUsage("pomodoro", "view", day(24));
  const ds = L.proposeRetirements(now, ["habits", "pomodoro", "notes"]);
  assert.deepEqual(ds.map((d) => (JSON.parse(d.payload!) as { area: string }).area), ["pomodoro", "notes"]);
  assert.match(ds[0].brief, /opened the app on 21 of the last 21 days but never opened pomodoro \(last used 2026-12-07\)/);
  sqlite.exec("DELETE FROM app_usage; DELETE FROM decisions;");
  for (let i = 0; i < 4; i++) U.recordUsage("habits", "view", day(i * 6));
  assert.deepEqual(L.proposeRetirements(now, ["habits", "notes"]), [], "only 4 active days: too little to judge");
});

test("model routing: proposes a free model that clearly beats the current one on evals", async () => {
  const ins = sqlite.prepare("INSERT INTO eval_results (id, run_id, case_id, agent, kind, passed, model, created_at) VALUES (?, 'r', ?, ?, 'bug', ?, ?, ?)");
  let i = 0;
  for (let k = 0; k < 6; k++) ins.run(`a${i++}`, `c${k}`, "review", k < 2 ? 1 : 0, "nvidia/nemotron-3.5-super-vl:free", day(1));
  for (let k = 0; k < 5; k++) ins.run(`a${i++}`, `c${k}`, "review", 1, "openai/gpt-oss-120b:free", day(1));
  const ds = await L.proposeModelSwitches(now);
  assert.equal(ds.length, 1);
  assert.equal(ds[0].title, "Switch the review agent to openai/gpt-oss-120b:free");
  assert.match(ds[0].brief, /passed 5\/5 \(100%\).*against 33% for nvidia\/nemotron-3.5-super-vl:free/);
  assert.deepEqual(await L.proposeModelSwitches(now), [], "not proposed twice");
});

test("PM agent: waits for enough use; then proposes from usage, skipping existing features", async () => {
  assert.deepEqual(await L.proposeFeatures(now), []);
  assert.equal(gw.requests, 0, "no LLM call without evidence");
  for (let i = 0; i < 10; i++) { U.recordUsage("habits", "view", day(i)); U.recordUsage("habits", "action", day(i)); }
  sqlite.prepare("INSERT INTO features (id, title, description, status, created_at) VALUES ('f1', 'Habit tracker with streaks', 'd', 'completed', ?)").run(now.toISOString());
  gw.reply(okReply(JSON.stringify({ proposals: [
    { title: "Habit tracker with streaks", problem: "p", evidence: "e", outcome: "o", acceptance: ["a", "b"], confidence: 80 },
    { title: "Habit reminders at your usual check-in time", problem: "You check in daily", evidence: "habits: 10 views, 10 saves on 10 days", outcome: "A reminder", acceptance: ["a reminder shows", "it can be turned off"], confidence: 70 },
  ] })));
  const ds = await L.proposeFeatures(now);
  assert.deepEqual(ds.map((d) => d.title), ["Habit reminders at your usual check-in time"]);
  assert.match(gw.bodies[0], /habits: 10 views, 10 actions, on 10 days/);
  assert.doesNotMatch(gw.bodies[0], /tok-123/);
});

test("monthly report: what shipped, how much the app was used, cost", () => {
  sqlite.prepare("INSERT INTO features (id, title, description, status, created_at) VALUES ('f1', 'Habit tracker', 'd', 'active', ?)").run(now.toISOString());
  sqlite.prepare("INSERT INTO milestones (id, feature_id, seq, title, description, acceptance, status, created_at) VALUES ('m1', 'f1', 1, 'Yearly heatmap', 'd', '[]', 'done', ?)").run(now.toISOString());
  sqlite.prepare("INSERT INTO delivery_iterations (id, trigger, feature_id, milestone_id, status, started_at) VALUES ('i1', 'schedule', 'f1', 'm1', 'SUCCEEDED', '2026-11-10T00:00:00Z')").run();
  U.recordUsage("habits", "view", "2026-11-12");
  const text = L.monthlyReportText(new Date("2026-12-01T09:00:00Z"));
  assert.match(text, /Project Evolve · November 2026/);
  assert.match(text, /• Habit tracker — Yearly heatmap/);
  assert.match(text, /You used the app on 1 days\. Most used: habits \(1 views, 0 saves\)/);
});
