import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { setupEnv, FakeGateway, okReply } from "./helpers.ts";

setupEnv();
const gw = new FakeGateway();
let Q: typeof import("../../src/core/idea-queue.ts");
let M: typeof import("../../src/core/modes.ts");
let A: typeof import("../../src/agents/architect.ts");
let S: typeof import("../../src/agents/strategist.ts");
let O: typeof import("../../src/agents/observer.ts");
let sqlite: typeof import("../../src/db/index.ts").sqlite;

const PROJECT = "p1";
const appDir = mkdtempSync(join(tmpdir(), "evolve-app-"));
writeFileSync(join(appDir, "index.html"), "<!doctype html><title>x</title><main></main>");

const complete = {
  summary: "s", spec: ["Add a panel to index.html"], acceptance: ["Panel shows"], risks: [], verdict: "build", verdictReason: "",
  userProblem: "Users can't see X", expectedOutcome: "Users see X", testPlan: ["Open the page and check the panel"],
};

let n = 0;
function seed(row: Partial<{ title: string; status: string; category: string; kind: string; source: string; rank: number; analysis: unknown; attempts: number }>) {
  const id = `i${++n}`;
  sqlite.prepare(`INSERT INTO ideas (id, project_id, title, description, category, kind, status, source, queue_rank, analysis, attempts, created_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, PROJECT, row.title ?? `Idea ${n}`, "d", row.category ?? "feature", row.kind ?? null, row.status ?? "queued", row.source ?? "system",
      row.rank ?? n, row.analysis === undefined ? null : JSON.stringify(row.analysis), row.attempts ?? 0, new Date(Date.now() + n).toISOString());
  return id;
}

before(async () => {
  await gw.start();
  ({ sqlite } = await import("../../src/db/index.ts"));
  Q = await import("../../src/core/idea-queue.ts");
  M = await import("../../src/core/modes.ts");
  A = await import("../../src/agents/architect.ts");
  S = await import("../../src/agents/strategist.ts");
  O = await import("../../src/agents/observer.ts");
  sqlite.prepare("INSERT INTO projects (id, name, app_dir, created_at, updated_at) VALUES (?, 'App', ?, ?, ?)")
    .run(PROJECT, appDir, new Date().toISOString(), new Date().toISOString());
});
after(() => gw.stop());

beforeEach(() => {
  gw.reset();
  sqlite.exec("DELETE FROM observations; DELETE FROM ideas; DELETE FROM llm_calls; DELETE FROM system_config; DELETE FROM evolution_cycles;");
});

// ---------- Modes ----------

test("old evolution modes map onto the new operating modes", () => {
  assert.equal(M.normaliseMode("features"), "feature");
  assert.equal(M.normaliseMode("quality"), "enhancement");
  assert.equal(M.normaliseMode("polish"), "enhancement");
  assert.equal(M.normaliseMode("optimization"), "optimisation");
  assert.equal(M.normaliseMode("nonsense"), null);
  assert.equal(M.getOperatingMode(), "feature", "default");
  sqlite.prepare("INSERT INTO system_config (key, value, updated_at) VALUES ('evolution_mode', 'quality', ?)").run(new Date().toISOString());
  assert.equal(M.getOperatingMode(), "enhancement", "falls back to the legacy setting");
  M.setOperatingMode("optimisation");
  assert.equal(M.getOperatingMode(), "optimisation");
});

test("kinds come from the item or its category, and modes allow a growing set", () => {
  assert.equal(M.kindOf({ category: "tool" }), "feature");
  assert.equal(M.kindOf({ category: "accessibility" }), "reliability");
  assert.equal(M.kindOf({ category: "architecture" }), "refactor");
  assert.equal(M.kindOf({ category: "architecture", kind: "feature" }), "feature");
  assert.equal(M.eligibleInMode("feature", { category: "performance" }), false);
  assert.equal(M.eligibleInMode("enhancement", { category: "performance" }), true);
  assert.equal(M.eligibleInMode("enhancement", { category: "architecture" }), false);
  assert.equal(M.eligibleInMode("optimisation", { category: "architecture" }), true);
  assert.equal(M.eligibleInMode("feature", { category: "architecture", source: "user" }), true, "a person's own items are always eligible");
  assert.equal(M.eligibleInMode("paused", { category: "feature", source: "user" }), false);
});

// ---------- Selection ----------

test("selection takes the first queued item the mode allows, in queue order", async () => {
  seed({ title: "Refactor router", category: "architecture", rank: 1 });
  const want = seed({ title: "Add search", category: "feature", rank: 2 });
  seed({ title: "Add tags", category: "feature", rank: 3 });
  assert.equal((await Q.peekNext())?.id, want);
  M.setOperatingMode("optimisation");
  assert.equal((await Q.peekNext())?.title, "Refactor router");
  M.setOperatingMode("paused");
  assert.equal(await Q.peekNext(), null);
});

test("shipped, dismissed and blocked items are never selected", async () => {
  seed({ status: "shipped", rank: 1 });
  seed({ status: "dismissed", rank: 2 });
  seed({ status: "blocked", rank: 3 });
  seed({ status: "failed", rank: 4 });
  assert.equal(await Q.peekNext(), null);
  const ok = seed({ rank: 5 });
  assert.equal((await Q.peekNext())?.id, ok);
});

test("an item is blocked after two failed attempts; an LLM outage uses no attempt", async () => {
  const id = seed({});
  await Q.finishIdea(id, { status: "failed", quotaPaused: true, error: "breaker open" });
  let row = sqlite.prepare("SELECT status, attempts FROM ideas WHERE id = ?").get(id) as { status: string; attempts: number };
  assert.deepEqual(row, { status: "queued", attempts: 0 });
  await Q.finishIdea(id, { status: "rejected", error: "tests failed" });
  row = sqlite.prepare("SELECT status, attempts FROM ideas WHERE id = ?").get(id) as typeof row;
  assert.deepEqual(row, { status: "queued", attempts: 1 });
  await Q.finishIdea(id, { status: "rejected", error: "tests failed again" });
  row = sqlite.prepare("SELECT status, attempts FROM ideas WHERE id = ?").get(id) as typeof row;
  assert.deepEqual(row, { status: "blocked", attempts: 2 });
  assert.equal(await Q.peekNext(), null);
  await Q.queueIdea(id);
  assert.equal((await Q.peekNext())?.id, id, "a person can re-queue a blocked item");
});

test("duplicates of shipped, dismissed or blocked work are detected", async () => {
  seed({ title: "Add dark mode toggle", status: "shipped" });
  seed({ title: "Kanban board with drag and drop", status: "dismissed" });
  assert.equal((await Q.findDuplicate("Add a dark-mode toggle"))?.status, "shipped");
  assert.equal((await Q.findDuplicate("Drag and drop kanban board"))?.status, "dismissed");
  assert.equal(await Q.findDuplicate("Add CSV export"), null);
});

test("the backlog refill is allowed only when nothing is eligible, once per 24 hours", async () => {
  const id = seed({});
  assert.equal((await Q.refillAllowed()).ok, false, "an eligible item exists");
  sqlite.prepare("UPDATE ideas SET status = 'shipped' WHERE id = ?").run(id);
  assert.equal((await Q.refillAllowed()).ok, true);
  sqlite.prepare("INSERT INTO llm_calls (id, agent, status, created_at) VALUES ('c1', 'strategize', 'error', ?)").run(new Date(Date.now() - 3600_000).toISOString());
  assert.equal((await Q.refillAllowed()).ok, false, "a failed refill an hour ago still counts");
  sqlite.prepare("UPDATE llm_calls SET created_at = ? WHERE id = 'c1'").run(new Date(Date.now() - 25 * 3600_000).toISOString());
  assert.equal((await Q.refillAllowed()).ok, true);
  M.setOperatingMode("paused");
  assert.equal((await Q.refillAllowed()).ok, false);
});

test("the backlog contract is checked field by field", () => {
  assert.equal(Q.isBriefComplete(complete as never), true);
  assert.deepEqual(Q.contractGaps({ ...complete, testPlan: [] } as never), ["test plan"]);
  assert.deepEqual(Q.contractGaps(null), ["user problem", "expected outcome", "acceptance criteria", "test plan"]);
  assert.equal(Q.isBriefComplete({ ...complete, spec: [] } as never), false);
});

test("an item interrupted mid-analysis is re-queued on boot without any LLM request", async () => {
  const id = seed({ status: "evaluating" });
  await Q.recoverInterrupted();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((sqlite.prepare("SELECT status FROM ideas WHERE id = ?").get(id) as { status: string }).status, "queued");
  assert.equal(gw.requests, 0);
});

// ---------- Call counts of the merged steps ----------

test("a complete brief is planned with zero LLM requests", () => {
  const plan = A.planFromContract(appDir, { title: "Add panel", description: "d" }, complete);
  assert.deepEqual(plan.acceptanceCriteria, ["Panel shows"]);
  assert.deepEqual(plan.testPlan, ["Open the page and check the panel"]);
  assert.ok(plan.steps.length >= 2, "spec step plus a test-plan step");
  assert.equal(plan.planSource, "brief");
  assert.equal(gw.requests, 0);
});

test("an incomplete brief costs exactly one planner request, which returns the contract", async () => {
  gw.reply(okReply(JSON.stringify({
    title: "t", approach: "a", steps: [{ step: 1, description: "Edit index.html", files: ["index.html"] }],
    filesToCreate: [], filesToModify: ["index.html"], filesToDelete: [], acceptanceCriteria: ["Works"], testPlan: ["Check it"],
    userProblem: "p", expectedOutcome: "o", regressionRisks: [], estimatedComplexity: "low",
  })));
  const plan = await A.plan(appDir, { title: "Add panel", description: "d", category: "feature" }, { appSummary: "app" });
  assert.equal(gw.requests, 1);
  assert.deepEqual(plan.testPlan, ["Check it"]);
});

test("the observer makes no LLM requests", async () => {
  sqlite.prepare("INSERT INTO evolution_cycles (id, project_id, cycle_number, status, created_at) VALUES ('cy1', ?, 1, 'running', ?)").run(PROJECT, new Date().toISOString());
  const obs = await O.observe(PROJECT, "cy1", appDir);
  assert.equal(gw.requests, 0);
  assert.ok(obs.qualityScore >= 0);
});

test("a refill is one request, drops duplicates and out-of-mode ideas, and returns a buildable pick", async () => {
  seed({ title: "Add dark mode toggle", status: "shipped" });
  sqlite.prepare("INSERT INTO evolution_cycles (id, project_id, cycle_number, status, created_at) VALUES ('cy2', ?, 2, 'running', ?)").run(PROJECT, new Date().toISOString());
  const pick = {
    title: "Add CSV export", description: "Export the table", kind: "feature", category: "feature", impact: 8, confidence: 8, effort: 4, strategicValue: 8, reason: "r",
    userProblem: "Users can't get their data out", expectedOutcome: "One-click CSV download",
    spec: ["Add an Export button to index.html"], acceptance: ["Clicking Export downloads a CSV"], testPlan: ["Click Export and open the file"],
  };
  gw.reply(okReply(JSON.stringify({
    ideas: [pick, { title: "Dark-mode toggle", kind: "feature", category: "ui" }, { title: "Rewrite the router", kind: "refactor", category: "architecture" }],
    selectedIdea: pick, selectionReason: "most value",
  })));
  const r = await S.strategize(PROJECT, "cy2", { observations: [], appSummary: "app", qualityScore: 50 });
  assert.equal(gw.requests, 1);
  assert.equal(r.selectedIdea?.title, "Add CSV export");
  assert.equal(r.ideas.length, 1, "the duplicate and the refactor (not allowed in feature mode) are dropped");
  const row = sqlite.prepare("SELECT status, analysis FROM ideas WHERE id = ?").get(r.selectedIdeaId) as { status: string; analysis: string };
  assert.equal(row.status, "building");
  assert.equal(Q.isBriefComplete(JSON.parse(row.analysis)), true, "the pick can be built without a planner call");
});

test("a refill whose only proposals are duplicates builds nothing", async () => {
  seed({ title: "Add dark mode toggle", status: "shipped" });
  sqlite.prepare("INSERT INTO evolution_cycles (id, project_id, cycle_number, status, created_at) VALUES ('cy3', ?, 3, 'running', ?)").run(PROJECT, new Date().toISOString());
  const dup = { title: "Add a dark mode toggle", kind: "feature", category: "ui" };
  gw.reply(okReply(JSON.stringify({ ideas: [dup], selectedIdea: dup })));
  const r = await S.strategize(PROJECT, "cy3", { observations: [], appSummary: "app", qualityScore: 50 });
  assert.equal(r.selectedIdea, null);
  assert.match(r.noActionJustification ?? "", /duplicate/);
});
