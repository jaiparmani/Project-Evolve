/**
 * Orchestration tests for the feature-delivery engine. Everything real except
 * the LLM: a temporary git repository with a small app, real worktrees,
 * merges and reverts, real `node --test` runs, and a fake gateway serving
 * scripted planner / engineer / reviewer replies (no credits are used).
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { setupEnv, FakeGateway, okReply, errorReply } from "./helpers.ts";

setupEnv({ EVOLVE_REVIEW_CONSENSUS: "false", EVOLVE_BREAKER_FAILURES: "3", EVOLVE_MAX_REQUESTS_PER_CYCLE: "10", EVOLVE_MIN_SOURCE_LINES: "10" });
const gw = new FakeGateway();

let E: typeof import("../../src/delivery/engine.ts");
let B: typeof import("../../src/delivery/backlog.ts");
let R: typeof import("../../src/delivery/retry.ts");
let S: typeof import("../../src/delivery/state.ts");
let V: typeof import("../../src/delivery/verify.ts");
let Budget: typeof import("../../src/llm/budget.ts");
let sqlite: typeof import("../../src/db/index.ts").sqlite;

// ---------- Fixture app in a git repo ----------

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf-8", env: GIT_ENV }).trim();

function makeRepo(): { root: string; app: string } {
  const root = mkdtempSync(join(tmpdir(), "evolve-repo-"));
  const app = join(root, "app");
  mkdirSync(join(app, "src"), { recursive: true });
  mkdirSync(join(app, "test"), { recursive: true });
  writeFileSync(join(root, ".gitignore"), "worktrees/\nnode_modules/\n");
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "fx", type: "module", scripts: { test: "node --test \"test/**/*.test.mjs\"" } }, null, 2));
  writeFileSync(join(app, "src", "notes.mjs"), "export function addNote(list, text) {\n  return [...list, { id: list.length + 1, text }];\n}\n");
  writeFileSync(join(app, "test", "notes.test.mjs"), `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { addNote } from "../src/notes.mjs";\ntest("adds a note", () => { assert.equal(addNote([], "a").length, 1); });\n`);
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "init");
  return { root, app };
}

/** Real checks, fast: syntax check (stands in for tsc) + node --test. */
async function fixtureChecks(dir: string) {
  const files = existsSync(join(dir, "src")) ? execFileSync("ls", [join(dir, "src")], { encoding: "utf-8" }).split("\n").filter((f) => f.endsWith(".mjs")) : [];
  let ts = { passed: true, ran: true, output: "ok" };
  for (const f of files) {
    try { execFileSync(process.execPath, ["--check", join(dir, "src", f)], { encoding: "utf-8", stdio: "pipe" }); }
    catch (e: any) { ts = { passed: false, ran: true, output: `error TS1005: ${String(e.stderr || e.message).slice(0, 800)}` }; break; }
  }
  let testCheck: { passed: boolean; ran: boolean; output: string };
  // Without NODE_TEST_CONTEXT: a nested runner would otherwise report to this one and exit 0.
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  try { testCheck = { passed: true, ran: true, output: execFileSync(process.execPath, ["--test", "test/**/*.test.mjs"], { cwd: dir, encoding: "utf-8", stdio: "pipe", env }) }; }
  catch (e: any) { testCheck = { passed: false, ran: true, output: String(e.stdout || "") + String(e.stderr || "") }; }
  return { typescriptCheck: ts, buildCheck: { passed: true, ran: false, output: "No build script" }, testCheck };
}

// ---------- Scripted agent replies ----------

const ACCEPTANCE = ["Notes can be tagged and untagged", "Notes can be searched by tag"];
const planReply = (milestones = 1) => okReply(JSON.stringify({
  tooSmall: false,
  scores: { userImpact: 8, productValue: 8, technicalSignificance: 6, completeness: 8, dependencies: 1, effortIterations: 2, risk: 3, roadmapRelevance: 8 },
  milestones: Array.from({ length: milestones }, (_, i) => ({
    title: i === 0 ? "Tag storage and search" : "Tag statistics",
    description: i === 0 ? "Store tags per note and search notes by tag" : "Count notes per tag",
    layers: ["backend", "testing"], subtasks: ["TagStore class", "search"],
    acceptance: i === 0 ? ACCEPTANCE : ["Counts notes per tag"],
    testPlan: ["tag, untag and search tests"],
    files: { create: [i === 0 ? "src/tags.mjs" : "src/tagstats.mjs", i === 0 ? "test/tags.test.mjs" : "test/tagstats.test.mjs"], modify: [] },
  })),
}));

const TAGS_SRC = `export function normaliseTag(tag) {
  const t = String(tag || "").trim().toLowerCase();
  if (!t) throw new Error("empty tag");
  return t.replace(/\\s+/g, "-");
}

export class TagStore {
  constructor() { this.byNote = new Map(); }
  tag(noteId, tag) {
    const t = normaliseTag(tag);
    const set = this.byNote.get(noteId) ?? new Set();
    set.add(t);
    this.byNote.set(noteId, set);
    return [...set];
  }
  untag(noteId, tag) {
    const set = this.byNote.get(noteId);
    if (!set) return [];
    set.delete(normaliseTag(tag));
    return [...set];
  }
  search(tag) {
    const t = normaliseTag(tag);
    return [...this.byNote.entries()].filter(([, s]) => s.has(t)).map(([id]) => id);
  }
}
`;
const TAGS_TEST = (expectSearch = "[1]") => `import { test } from "node:test";
import assert from "node:assert/strict";
import { TagStore, normaliseTag } from "../src/tags.mjs";
test("normalises tags", () => { assert.equal(normaliseTag(" Work Item "), "work-item"); });
test("tags and untags a note", () => { const s = new TagStore(); s.tag(1, "a"); assert.deepEqual(s.untag(1, "a"), []); });
test("searches notes by tag", () => { const s = new TagStore(); s.tag(1, "x"); s.tag(2, "y"); assert.deepEqual(s.search("x"), ${expectSearch}); });
`;
const implReply = (files: Record<string, string>) => okReply(JSON.stringify({
  changes: Object.entries(files).map(([path, content]) => ({ action: existsSync(path) ? "modify" : "create", path, content })), summary: "implemented",
}));
const goodImpl = () => implReply({ "src/tags.mjs": TAGS_SRC, "test/tags.test.mjs": TAGS_TEST() });
const reviewReply = (passed = [true, true], approved = true) => okReply(JSON.stringify({
  approved, superficial: false, feedback: approved ? "Implements tagging with tests" : "Bug in search",
  criteria: ACCEPTANCE.map((c, i) => ({ criterion: c, passed: passed[i] ?? true, evidence: "src/tags.mjs" })),
}));

// ---------- Harness ----------

let repo: { root: string; app: string };
let sleeps: number[] = [];
function deps(extra: Partial<import("../../src/delivery/engine.ts").DeliveryDeps> = {}) {
  return {
    appDir: repo.app, runChecks: fixtureChecks, pushFiles: async () => ({ success: true }),
    sleep: async (ms: number) => { sleeps.push(ms); }, rand: () => 0.5, now: Date.now,
    verifyAfterMerge: true, autoDeploy: false, iterationMs: 45 * 60_000, ...extra,
  };
}

function newFeature(title = "Note tagging with tag search") {
  return B.createFeature({ title, description: "Let users tag notes and find notes by tag, with persistence and tests.", source: "user" });
}

before(async () => {
  await gw.start();
  ({ sqlite } = await import("../../src/db/index.ts"));
  E = await import("../../src/delivery/engine.ts");
  B = await import("../../src/delivery/backlog.ts");
  R = await import("../../src/delivery/retry.ts");
  S = await import("../../src/delivery/state.ts");
  V = await import("../../src/delivery/verify.ts");
  Budget = await import("../../src/llm/budget.ts");
});
after(() => gw.stop());

beforeEach(() => {
  gw.reset();
  sleeps = [];
  delete process.env.EVOLVE_RETRY_MAX_ATTEMPTS; delete process.env.EVOLVE_MAX_CORRECTIONS;
  Budget.closeBreaker("test");
  sqlite.exec("DELETE FROM features; DELETE FROM milestones; DELETE FROM delivery_iterations; DELETE FROM delivery_transitions; DELETE FROM delivery_attempts; DELETE FROM retry_schedule; DELETE FROM llm_calls; DELETE FROM system_config WHERE key IN ('budget_policy', 'operating_mode');");
  repo = makeRepo();
});

const states = (id: string) => (S.transitions(id) as Array<{ to_state: string }>).map((t) => t.to_state);
const mainHas = (path: string) => existsSync(join(repo.app, path));

// ---------- 1. Success ----------

test("1. a feature milestone is implemented, verified on the real diff, committed and merged", async () => {
  const f = newFeature();
  gw.reply(planReply(), goodImpl(), reviewReply());
  const r = await E.runDelivery("test", deps());
  assert.equal(r.status, "SUCCEEDED", r.error);
  assert.ok(mainHas("src/tags.mjs") && mainHas("test/tags.test.mjs"), "merged into the main checkout");
  assert.match(git(repo.root, "log", "--oneline", "-3"), /Tag storage and search/);
  const checks = Object.fromEntries(r.report!.checks.map((c) => [c.id, c.passed]));
  for (const id of ["code_changes", "relevant", "tests_added", "tests_pass", "build", "no_regression", "reviewed", "acceptance", "committed", "persisted"]) assert.equal(checks[id], true, id);
  assert.equal(r.report!.diff.testCasesAdded, 3);
  assert.deepEqual(states(r.iterationId), ["QUEUED", "FEATURE_SELECTED", "FEATURE_PLANNED", "MILESTONE_SELECTED", "IMPLEMENTATION_STARTED", "IMPLEMENTATION_COMPLETED", "TESTING", "CODE_REVIEW", "ACCEPTANCE_CHECK", "COMMIT", "ITERATION_SUCCEEDED"]);
  assert.equal(B.getFeature(f.id)!.status, "completed");
  assert.equal(gw.requests, 3, "plan + implement + review");
  assert.ok(!git(repo.root, "worktree", "list").includes("worktrees/it-"), "worktree removed");
});

// ---------- 2. Compilation failure → correction ----------

test("2. a compilation failure is diagnosed and corrected before success", async () => {
  newFeature();
  gw.reply(planReply(), implReply({ "src/tags.mjs": TAGS_SRC.replace("return [...set];\n  }\n  untag", "return [...set;\n  }\n  untag"), "test/tags.test.mjs": TAGS_TEST() }), goodImpl(), reviewReply());
  const r = await E.runDelivery("test", deps());
  assert.equal(r.status, "SUCCEEDED", r.error);
  const s = states(r.iterationId);
  assert.ok(s.includes("VALIDATION_FAILED") && s.includes("FAILURE_ANALYSIS") && s.includes("CORRECTION") && s.includes("RETRY"));
  const failed = sqlite.prepare("SELECT failure_class, error, strategy FROM delivery_attempts WHERE iteration_id = ? AND status = 'failed'").get(r.iterationId) as any;
  assert.equal(failed.failure_class, "correctable");
  assert.match(failed.error, /^compile:/);
  assert.match(gw.bodies[2], /Corrective strategy: Fix the type and syntax errors/, "the engineer is told the error and the strategy");
});

// ---------- 3. Test failure → correction ----------

test("3. a failing test is fixed by a corrective change, not by retrying blindly", async () => {
  newFeature();
  gw.reply(planReply(), implReply({ "src/tags.mjs": TAGS_SRC, "test/tags.test.mjs": TAGS_TEST("[2]") }), goodImpl(), reviewReply());
  const r = await E.runDelivery("test", deps());
  assert.equal(r.status, "SUCCEEDED", r.error);
  const failed = sqlite.prepare("SELECT error FROM delivery_attempts WHERE iteration_id = ? AND status = 'failed'").get(r.iterationId) as any;
  assert.match(failed.error, /^tests:/);
  assert.match(gw.bodies[2], /Make the failing tests pass by fixing the implementation/);
  assert.equal(gw.requests, 4, "the review is only paid for once the gates pass");
});

// ---------- 4. Transient 429 → backoff → recovery ----------

test("4. a 429 from the gateway backs off with full jitter and then recovers", async () => {
  newFeature();
  gw.reply(planReply(), errorReply(429, { error: { message: "slow down" } }), goodImpl(), reviewReply());
  const r = await E.runDelivery("test", deps());
  assert.equal(r.status, "SUCCEEDED", r.error);
  assert.deepEqual(sleeps, [15_000], "random(0, min(15min, 30s × 2^0)) with rand=0.5");
  assert.ok(states(r.iterationId).includes("RETRY"));
  const it = sqlite.prepare("SELECT recovered FROM delivery_iterations WHERE id = ?").get(r.iterationId) as any;
  assert.ok(it.recovered >= 1);
});

// ---------- 5. Gateway outage across retries ----------

test("5. a gateway outage backs off, opens the breaker, and schedules a durable resume instead of looping", async () => {
  newFeature();
  gw.reply(planReply(), errorReply(503), errorReply(503), errorReply(503), errorReply(503), errorReply(503));
  const r = await E.runDelivery("test", deps());
  assert.equal(r.status, "RETRYING", r.error);
  assert.equal(sleeps.length, 1, "one in-iteration backoff before the breaker opened");
  assert.equal(Budget.breakerStatus().view, "open");
  const retry = R.nextRetry();
  assert.ok(retry && retry.status === "pending" && Date.parse(retry.due_at) > Date.now(), "resume is scheduled durably for after the cooldown");
  assert.ok(gw.requests <= 4, `bounded HTTP requests (${gw.requests})`);
  assert.ok(!mainHas("src/tags.mjs"), "nothing merged");
});

// ---------- 6. Budget exhaustion ----------

test("6. running out of budget mid-milestone stops without claiming success and keeps the work", async () => {
  const f = newFeature();
  Budget.setPolicy({ maxCallsPerIteration: 3 });
  gw.reply(planReply(), implReply({ "src/tags.mjs": TAGS_SRC, "test/tags.test.mjs": TAGS_TEST("[2]") }));
  const r = await E.runDelivery("test", deps());
  assert.equal(r.status, "BUDGET_EXHAUSTED", r.error);
  const m = B.getMilestones(f.id)[0];
  assert.notEqual(m.status, "done");
  assert.ok(m.partial_patch && m.partial_patch.includes("TagStore"), "partial work saved for the next iteration");
  assert.ok(!mainHas("src/tags.mjs"));
});

// ---------- 7. Restart during implementation ----------

test("7. a restart mid-implementation is recovered: the iteration closes and the same milestone resumes", async () => {
  const f = newFeature();
  gw.reply(planReply());
  // First run: the engineer "crashes the process" (never returns); simulate by recording state and stopping.
  const crashed = E.runDelivery("test", deps({ implement: () => new Promise(() => {}) as never }));
  await new Promise((r) => setTimeout(r, 1500));
  const live = sqlite.prepare("SELECT id, state, milestone_id FROM delivery_iterations ORDER BY started_at DESC LIMIT 1").get() as any;
  assert.equal(live.state, "IMPLEMENTATION_STARTED");
  void crashed; // the promise is abandoned, as a dead process would abandon it
  // "Reboot":
  assert.equal(E.recoverDelivery(), 1);
  assert.equal(S.currentState(live.id), "CANCELLED");
  gw.reply(goodImpl(), reviewReply());
  const r = await E.runDelivery("test", deps());
  assert.equal(r.status, "SUCCEEDED", r.error);
  assert.equal(r.milestoneId, live.milestone_id, "the interrupted milestone resumed");
  assert.equal(gw.requests, 3, "no replanning after the restart (plan once + implement + review)");
  assert.equal(B.getFeature(f.id)!.status, "completed");
});

// ---------- 8. Duplicate scheduler triggers ----------

test("8. duplicate hourly triggers for the same slot run once", async () => {
  const Sch = await import("../../src/core/scheduler.ts");
  let runs = 0;
  Sch.startScheduler(async () => { runs++; return { status: "no_work" }; });
  Sch.setSchedulerSettings({ enabled: true });
  const [a, b] = await Promise.all([Sch.runIteration("external"), Sch.runIteration("schedule")]);
  assert.equal(runs, 1);
  assert.deepEqual([a.status, b.status].sort(), ["duplicate", "ran"]);
  Sch.setSchedulerSettings({ enabled: false });
  Sch.stopScheduler();
});

// ---------- 9. Duplicate agent invocation ----------

test("9. the same agent operation cannot run twice, and a busy milestone is not taken by a second iteration", async () => {
  const f = newFeature();
  gw.reply(planReply());
  B.saveMilestones(f.id, [{ title: "M", description: "d", layers: [], subtasks: [], acceptance: ACCEPTANCE, testPlan: ["t"], files: { create: ["src/tags.mjs"], modify: [] } }]);
  const m = B.getMilestones(f.id)[0];
  E.startAttempt("it-a", m.id, 1, "implement");
  assert.throws(() => E.startAttempt("it-b", m.id, 1, "implement"), (e: Error) => e.name === "DuplicateInvocation");
  // A live iteration holds the milestone:
  S.createIteration("other", "test");
  sqlite.prepare("UPDATE delivery_iterations SET state = 'IMPLEMENTATION_STARTED', milestone_id = ? WHERE id = 'other'").run(m.id);
  B.setFeatureStatus(f.id, "active");
  gw.reset();
  const r = await E.runDelivery("test", deps());
  assert.equal(r.status, "CANCELLED");
  assert.equal(gw.requests, 0, "no LLM call was made");
});

// ---------- 10. Failed git commit ----------

test("10. a failed commit fails the iteration, keeps the branch and the patch, and merges nothing", async () => {
  const f = newFeature();
  gw.reply(planReply(), goodImpl(), reviewReply());
  const failingGit = { ...E.realGit, commit: () => { throw new Error("fatal: unable to write new index file"); } };
  const r = await E.runDelivery("test", deps({ git: failingGit }));
  assert.equal(r.status, "FAILED");
  assert.match(r.error!, /Commit failed/);
  assert.ok(git(repo.root, "branch", "--list", "evolve/*").length > 0, "branch preserved");
  const m = B.getMilestones(f.id)[0];
  assert.ok(m.partial_patch?.includes("TagStore"));
  assert.notEqual(m.status, "done");
  assert.ok(!mainHas("src/tags.mjs"));
});

// ---------- 11. Failed acceptance validation ----------

test("11. unmet acceptance criteria are never reported as success: partial progress is recorded", async () => {
  process.env.EVOLVE_MAX_CORRECTIONS = "2";
  const f = newFeature();
  gw.reply(planReply(), goodImpl(), reviewReply([true, false]), goodImpl(), reviewReply([true, false]));
  const r = await E.runDelivery("test", deps());
  assert.equal(r.status, "PARTIALLY_SUCCEEDED", r.error);
  const m = B.getMilestones(f.id)[0];
  assert.equal(m.status, "partial");
  assert.match(m.progress_notes!, /1\/2 acceptance criteria met/);
  assert.ok(!mainHas("src/tags.mjs"), "not merged");
  assert.notEqual(B.getFeature(f.id)!.status, "completed");
});

// ---------- 12. Rollback after regression ----------

test("12. a regression found after merging is rolled back", async () => {
  newFeature();
  gw.reply(planReply(), goodImpl(), reviewReply());
  const checks = async (dir: string) => {
    const c = await fixtureChecks(dir);
    if (dir === repo.app) return { ...c, testCheck: { passed: false, ran: true, output: "not ok 1 - integration\n# tests 4\n# pass 3\n# fail 1" } };
    return c;
  };
  const r = await E.runDelivery("test", deps({ runChecks: checks }));
  assert.equal(r.status, "FAILED");
  assert.match(r.error!, /rolled back/);
  assert.ok(!mainHas("src/tags.mjs"), "the merge was reverted");
  assert.match(git(repo.root, "log", "-1", "--format=%s"), /^Revert/);
  const it = sqlite.prepare("SELECT regression FROM delivery_iterations WHERE id = ?").get(r.iterationId) as any;
  assert.equal(it.regression, 1);
});

// ---------- 13. Durable retry survives and resumes ----------

test("13. a scheduled retry is persisted, not run early, and resumes the same feature when due", async () => {
  const f = newFeature();
  gw.reply(planReply());
  B.saveMilestones(f.id, [{ title: "Tag storage and search", description: "d", layers: [], subtasks: [], acceptance: ACCEPTANCE, testPlan: ["t"], files: { create: ["src/tags.mjs"], modify: [] } }]);
  newFeature("Habit tracker with streaks and a yearly heatmap"); // a competing feature
  gw.reset();
  const due = Date.now() + 10 * 60_000;
  R.scheduleRetry({ featureId: f.id, milestoneId: B.getMilestones(f.id)[0].id, operation: "implement", failureClass: "transient", attempt: 1, delayMs: 10 * 60_000, error: "503" });
  assert.equal(R.dueRetry(), null, "not due yet");
  gw.reply(goodImpl(), reviewReply());
  const r = await E.runDelivery("retry", deps({ now: () => due + 1000 }));
  assert.equal(r.status, "SUCCEEDED", r.error);
  assert.equal(r.featureId, f.id, "resumed the retried feature, not the competing one");
  assert.equal(R.nextRetry(), null, "the retry was consumed once");
});

// ---------- 14. Multi-iteration feature ----------

test("14. a feature continues across iterations without replanning", async () => {
  const f = newFeature();
  newFeature("Habit tracker with streaks and a yearly heatmap");
  gw.reply(planReply(2), goodImpl(), reviewReply());
  const r1 = await E.runDelivery("test", deps());
  assert.equal(r1.status, "SUCCEEDED", r1.error);
  assert.equal(B.getFeature(f.id)!.status, "active", "still active with a milestone left");
  gw.reset();
  const STATS = `import { TagStore } from "./tags.mjs";\nexport function countByTag(store) {\n  const counts = new Map();\n  for (const set of store.byNote.values()) {\n    for (const t of set) {\n      counts.set(t, (counts.get(t) ?? 0) + 1);\n    }\n  }\n  return Object.fromEntries([...counts.entries()].sort());\n}\nexport function topTag(store) {\n  const c = countByTag(store);\n  const entries = Object.entries(c);\n  if (!entries.length) return null;\n  return entries.sort((a, b) => b[1] - a[1])[0][0];\n}\nexport { TagStore };\n`;
  const STATS_TEST = `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { TagStore, countByTag, topTag } from "../src/tagstats.mjs";\ntest("counts notes per tag", () => { const s = new TagStore(); s.tag(1, "a"); s.tag(2, "a"); assert.deepEqual(countByTag(s), { a: 2 }); });\ntest("top tag", () => { const s = new TagStore(); s.tag(1, "b"); assert.equal(topTag(s), "b"); });\n`;
  gw.reply(implReply({ "src/tagstats.mjs": STATS, "test/tagstats.test.mjs": STATS_TEST }),
    okReply(JSON.stringify({ approved: true, superficial: false, feedback: "ok", criteria: [{ criterion: "Counts notes per tag", passed: true, evidence: "countByTag" }] })));
  const r2 = await E.runDelivery("test", deps());
  assert.equal(r2.status, "SUCCEEDED", r2.error);
  assert.equal(r2.featureId, f.id, "did not switch to the other feature");
  assert.equal(gw.requests, 2, "no planning call in the second iteration");
  assert.equal(B.getFeature(f.id)!.status, "completed");
  assert.ok(mainHas("src/tagstats.mjs"));
});

// ---------- 15. Trivial items are never selected as features ----------

test("15. trivial backlog items are not selected as features; they are consolidated", () => {
  B.createFeature({ title: "Configure ESLint", description: "Add eslint", source: "system" });
  B.createFeature({ title: "Add ARIA labels", description: "aria", source: "system" });
  assert.equal(B.selectFeature("optimisation"), null, "nothing substantial to select");
  const habit = B.createFeature({ title: "Habit tracker with streaks and a yearly heatmap", description: "Track daily habits with streak counting, a yearly heatmap and persistence.", source: "user" });
  assert.equal(B.selectFeature("feature")!.feature.id, habit.id);

  // Restructuring old ideas: duplicates collapse, trivial items join one coherent feature, nothing is deleted.
  sqlite.exec("DELETE FROM features");
  const proj = (sqlite.prepare("SELECT id FROM projects LIMIT 1").get() as any)?.id ?? (sqlite.prepare("INSERT INTO projects (id, name, description, app_dir, identity, created_at, updated_at) VALUES ('p', 'p', 'p', '.', 'p', 'x', 'x') RETURNING id").get() as any).id;
  const ins = sqlite.prepare("INSERT INTO ideas (id, project_id, title, description, category, status, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const t = new Date().toISOString();
  ins.run("i1", proj, "Configure ESLint Linting Pipeline", "lint", "architecture", "failed", "system", t);
  ins.run("i2", proj, "Add ESLint Configuration and NPM Script", "lint", "architecture", "failed", "system", t);
  ins.run("i3", proj, "Set Up ESLint and Prettier", "lint", "architecture", "queued", "system", t);
  ins.run("i4", proj, "Kanban board with drag-and-drop", "Columns, cards, drag and drop between columns, saved in local storage.", "feature", "queued", "user", t);
  ins.run("i5", proj, "Kanban board with drag and drop", "duplicate", "feature", "queued", "system", t);
  ins.run("i6", proj, "Polish visual design and UX", "never queued AI suggestion", "polish", "proposed", "system", t);
  const r = B.restructureBacklog();
  assert.equal(r.ideasLinked, 5, "queued/failed items are folded; the never-queued AI suggestion is not");
  assert.equal((sqlite.prepare("SELECT feature_id FROM ideas WHERE id = 'i6'").get() as any).feature_id, null, "kept as history");
  const feats = B.listFeatures();
  assert.equal(feats.filter((x) => /kanban/i.test(x.title)).length, 1, "duplicates collapse into one feature");
  const tooling = feats.find((x) => x.epic === "bucket:tooling")!;
  assert.ok(tooling && tooling.kind === "reliability", "lint items consolidated into one quality-gates feature");
  assert.equal((sqlite.prepare("SELECT count(*) AS n FROM ideas WHERE id IN ('i1','i2','i3','i4','i5','i6')").get() as any).n, 6, "no idea deleted");
  assert.equal(B.selectFeature("feature")!.feature.title.toLowerCase().includes("kanban"), true, "feature mode picks the real feature, not tooling");
  assert.equal(B.restructureBacklog().ideasLinked, 0, "idempotent");
});

// ---------- Units: backoff, classification, state machine, diff analysis ----------

test("backoff is random(0, min(max, initial × 2^attempt)) and capped at 15 minutes", () => {
  const p = R.retryPolicy("transient");
  assert.deepEqual([p.initialDelayMs, p.multiplier, p.maxDelayMs, p.maxAttempts], [30_000, 2, 900_000, 4]);
  assert.equal(R.backoffDelay(0, p, () => 0.999999), 29_999);
  assert.equal(R.backoffDelay(3, p, () => 1), 240_000);
  assert.equal(R.backoffDelay(10, p, () => 1), 900_000);
  assert.equal(R.backoffDelay(2, p, () => 0), 0);
});

test("failures are classified into transient, correctable and non-retryable", () => {
  const { LLMCallError } = Budget;
  assert.equal(R.classifyFailure(new LLMCallError("x", "unavailable", "global", null, 429)).failureClass, "transient");
  assert.equal(R.classifyFailure(new LLMCallError("x", "unavailable", "global", null, 502)).code, "gateway_5xx");
  assert.equal(R.classifyFailure(new LLMCallError("x", "unavailable", "global", null, 401)).failureClass, "non_retryable");
  assert.equal(R.classifyFailure(new LLMCallError("x", "budget", "iteration")).code, "budget");
  assert.equal(R.classifyFailure(new Error("SQLITE_BUSY: database is locked")).code, "db_busy");
  assert.equal(R.classifyFailure(new Error("GITHUB_TOKEN not set")).failureClass, "non_retryable");
  assert.equal(R.classifyFailure(new Error("Cannot read properties of undefined")).failureClass, "correctable");
});

test("the state machine refuses invalid transitions", () => {
  S.createIteration("sm", "test");
  assert.throws(() => S.transition("sm", "COMMIT"), (e: Error) => e.name === "InvalidTransition");
  S.transition("sm", "FEATURE_SELECTED");
  S.transition("sm", "NO_WORK");
  assert.throws(() => S.transition("sm", "FEATURE_SELECTED"), /Invalid/);
});

test("docs, lockfiles, styles and whitespace-only edits are not substantive", () => {
  writeFileSync(join(repo.app, "README.md"), "# Lots of docs\n".repeat(50));
  writeFileSync(join(repo.app, "package-lock.json"), "{}\n".repeat(50));
  writeFileSync(join(repo.app, "src", "notes.mjs"), readFileSync(join(repo.app, "src", "notes.mjs"), "utf-8").replace(/\n/g, "\n\n  "));
  const d = V.analyseDiff(repo.app, git(repo.root, "rev-parse", "HEAD"));
  assert.equal(d.substantive, false);
  assert.equal(d.sourceLines, 0, "whitespace-only source edits count as nothing");
  assert.deepEqual(d.files.map((f) => f.kind).sort(), ["docs", "lockfile"]);
});

test("pre-existing type errors don't block a change; new ones do", () => {
  const diff = { files: [], sourceLines: 40, sourceFiles: ["src/a.ts"], testFiles: ["test/a.test.mjs"], testCasesAdded: 2, substantive: true, patch: "+feature tagging search" };
  const ok = { passed: true, ran: true, output: "# tests 3\n# pass 3\n# fail 0" };
  const old = "src/x.ts(1,1): error TS7016: Could not find a declaration file for module 'express'.";
  const base = { typescriptCheck: { passed: false, ran: true, output: old }, buildCheck: ok, testCheck: { passed: true, ran: true, output: "# tests 1\n# pass 1\n# fail 0" } };
  const same = V.verifyChange({ diff, checks: { ...base, testCheck: ok }, baseline: base, plannedFiles: ["src/a.ts"], goalTexts: ["feature tagging search"] });
  assert.equal(same.checks.find((c) => c.id === "build")!.passed, true);
  const worse = V.verifyChange({ diff, checks: { ...base, testCheck: ok, typescriptCheck: { passed: false, ran: true, output: `${old}\nsrc/a.ts(3,5): error TS2339: Property 'moveCard' does not exist.` } }, baseline: base, plannedFiles: ["src/a.ts"], goalTexts: ["feature tagging search"] });
  assert.equal(worse.failure?.code, "compile");
  assert.match(worse.failure!.message, /moveCard/);
  assert.doesNotMatch(worse.failure!.message, /TS7016/, "only the new error is reported to the engineer");
});

test("new tests count when they run by name, even if a rewrite keeps the total flat", () => {
  const ok = (body: string) => ({ passed: true, ran: true, output: body });
  const base = { typescriptCheck: ok(""), buildCheck: ok(""), testCheck: ok("ok 1 - old a\nok 2 - old b\n# tests 2\n# pass 2\n# fail 0") };
  const diff = { files: [], sourceLines: 40, sourceFiles: ["src/a.ts"], testFiles: ["test/router.test.mjs"], testCasesAdded: 1, testNames: ["known tool routes return 200"], substantive: true, patch: "+feature routing" };
  const ranFlat = V.verifyChange({ diff, checks: { ...base, testCheck: ok("ok 1 - old a\nok 2 - known tool routes return 200\n# tests 2\n# pass 2\n# fail 0") }, baseline: base, plannedFiles: ["src/a.ts"], goalTexts: ["feature routing"] });
  const tp = ranFlat.checks.find((c) => c.id === "tests_pass")!;
  assert.equal(tp.passed, true, tp.detail);
  assert.match(tp.detail, /new tests ran: known tool routes return 200/);

  const notRun = V.verifyChange({ diff, checks: base, baseline: base, plannedFiles: ["src/a.ts"], goalTexts: ["feature routing"] });
  assert.equal(notRun.failure?.code, "missing_tests");
  assert.match(notRun.checks.find((c) => c.id === "tests_pass")!.detail, /None of the added tests ran: "known tool routes return 200".*test\/router\.test\.mjs/);

  assert.equal(V.testRan("✔ known tool routes return 200 (3.2ms)", "known tool routes return 200"), true);
  assert.equal(V.testRan("# Subtest: known tool routes return 200", "known tool routes return 200"), false);
});

test("a regression names the tests that stopped passing", () => {
  const ok = (body: string) => ({ passed: true, ran: true, output: body });
  const base = { typescriptCheck: ok(""), buildCheck: ok(""), testCheck: ok("ok 1 - health answers\nok 2 - home page renders (3.1ms)\nok 3 - notes list\nok 4 - skipped one # SKIP\n# tests 4\n# pass 3\n# fail 0") };
  const diff = { files: [], sourceLines: 40, sourceFiles: ["src/a.ts"], testFiles: ["test/router.test.mjs"], testCasesAdded: 1, testNames: ["tool pages"], substantive: true, patch: "+feature routing" };
  const r = V.verifyChange({ diff, checks: { ...base, testCheck: ok("ok 1 - health answers\nok 2 - tool pages\n# tests 2\n# pass 2\n# fail 0") }, baseline: base, plannedFiles: ["src/a.ts"], goalTexts: ["feature routing"] });
  assert.equal(r.failure?.code, "regression");
  assert.match(r.failure!.message, /dropped 3 → 2; no longer passing \(failing, or deleted or renamed\): "home page renders", "notes list"/);
  assert.doesNotMatch(r.failure!.message, /health answers|skipped one/);
  assert.deepEqual([...V.passingTests("✔ a (1ms)\n✖ b\nnot ok 3 - c\nok 4 - d")], ["a", "d"]);
});

test("a page served with unfilled template placeholders fails the runtime check, unless it already did", () => {
  const ok = (body: string) => ({ passed: true, ran: true, output: body });
  const base = { typescriptCheck: ok(""), buildCheck: ok(""), testCheck: ok("ok 1 - a\n# tests 1\n# pass 1\n# fail 0") };
  const after = { ...base, testCheck: ok("ok 1 - a\nok 2 - tool pages\n# tests 2\n# pass 2\n# fail 0") };
  const diff = { files: [], sourceLines: 40, sourceFiles: ["src/a.ts"], testFiles: ["test/router.test.mjs"], testCasesAdded: 1, testNames: ["tool pages"], substantive: true, patch: "+feature tools layout" };
  const raw = { ran: true, started: true, results: [{ path: "/", status: 200 }, { path: "/tools/calculator/", status: 200, unfilled: ["{{title}}"] }], log: "" };
  const clean = { ran: true, started: true, results: [{ path: "/", status: 200 }, { path: "/tools/calculator/", status: 404 }], log: "" };
  const r = V.verifyChange({ diff, checks: after, baseline: base, plannedFiles: ["src/a.ts"], goalTexts: ["feature tools layout"], runtime: raw, baselineRuntime: clean });
  assert.equal(r.failure?.code, "runtime");
  assert.match(r.failure!.message, /GET \/tools\/calculator\/ → 200 but the page was served with unfilled template placeholders: \{\{title\}\}/);
  const already = V.verifyChange({ diff, checks: after, baseline: base, plannedFiles: ["src/a.ts"], goalTexts: ["feature tools layout"], runtime: raw, baselineRuntime: raw });
  assert.equal(already.checks.find((c) => c.id === "runtime")!.passed, true, "a placeholder that was already there doesn't block an unrelated change");
});

test("a hard-coded <base> tag is reported with the instruction to remove it", () => {
  const ok = (body: string) => ({ passed: true, ran: true, output: body });
  const base = { typescriptCheck: ok(""), buildCheck: ok(""), testCheck: ok("ok 1 - a\n# tests 1\n# pass 1\n# fail 0") };
  const after = { ...base, testCheck: ok("ok 1 - a\nok 2 - b\n# tests 2\n# pass 2\n# fail 0") };
  const patch = "diff --git a/src/views/layout.html b/src/views/layout.html\n+++ b/src/views/layout.html\n+<base href=\"/app/\">\n+<a href=\"tools/x/\">x</a>";
  const diff = { files: [], sourceLines: 40, sourceFiles: ["src/a.ts"], testFiles: ["test/b.test.mjs"], testCasesAdded: 1, testNames: ["b"], substantive: true, patch: patch + "\n+feature tools layout" };
  const r = V.verifyChange({ diff, checks: after, baseline: base, plannedFiles: ["src/a.ts"], goalTexts: ["feature tools layout"] });
  const c = r.checks.find((x) => x.id === "mount_safe")!;
  assert.equal(c.passed, false, c.detail);
  assert.match(c.detail, /Remove the <base> tag: the server inserts/);
});

test("analyseDiff records the names of added tests", () => {
  writeFileSync(join(repo.app, "test", "named.test.mjs"), 'import { test } from "node:test";\ntest("adds a card", () => {});\nit(`moves ${"x"} card`, () => {});\n');
  const d = V.analyseDiff(repo.app, git(repo.root, "rev-parse", "HEAD"));
  assert.deepEqual(d.testNames, ["adds a card"], "template names with placeholders are skipped");
  rmSync(join(repo.app, "test", "named.test.mjs"));
});

test("rootCause shows why a whole test file crashed, not just 'test failed'", async () => {
  const { rootCause } = await import("../../src/delivery/retry.ts");
  const out = [
    "TAP version 13",
    "# node:fs:560",
    "#   return binding.open(",
    "# Error: ENOENT: no such file or directory, open '/app/dist/views/layout.html'",
    "#     at Object.openSync (node:fs:560:18)",
    "#     at file:///app/dist/server.js:21:14",
    "# Node.js v22.23.4",
    "# Subtest: test/router.test.mjs",
    "not ok 1 - test/router.test.mjs",
    "  ---",
    "  location: '/app/test/router.test.mjs:1:1'",
    "  failureType: 'testCodeFailure'",
    "  exitCode: 1",
    "  error: 'test failed'",
    "  ...",
    "# Subtest: ok one",
    "ok 2 - ok one",
    "# tests 2",
  ].join("\n");
  const r = rootCause(out);
  assert.match(r, /not ok 1 - test\/router\.test\.mjs\n  crashed while loading:\n    Error: ENOENT: no such file or directory, open '\/app\/dist\/views\/layout\.html'/);
  assert.match(r, /dist\/server\.js:21:14/);
  assert.doesNotMatch(r, /node:fs|Node\.js v22/);

  const served500 = [
    "TAP version 13",
    "# Error: ENOENT: no such file or directory, open '/app/dist/views/tools/overview.html'",
    "#     at Object.openSync (node:fs:560:18)",
    "#     at Server.<anonymous> (file:///app/dist/server.js:40:9)",
    "# Subtest: overview reachable",
    "not ok 1 - overview reachable",
    "  ---",
    "  error: |-",
    "    Overview should be reachable",
    "    500 !== 200",
    "  ...",
  ].join("\n");
  const r2 = rootCause(served500);
  assert.match(r2, /errors the app logged during this test:\n    Error: ENOENT.*overview\.html'\n        at Server.<anonymous> \(file:\/\/\/app\/dist\/server\.js:40:9\)/);
  assert.match(r2, /500 !== 200/);
  // Plain diagnostics without an error are not attached.
  assert.doesNotMatch(rootCause("# Subtest: a\nnot ok 1 - a\n  error: 'x'"), /logged/);
});

test("rootCause keeps actual vs expected and the location of a failing node test", async () => {
  const { rootCause } = await import("../../src/delivery/retry.ts");
  const tap = [
    "TAP version 13",
    "# Subtest: POST /api/kanban accepts new card",
    "not ok 2 - POST /api/kanban accepts new card",
    "  ---",
    "  duration_ms: 12.3",
    "  type: 'test'",
    "  location: '/app/test/kanbanApi.test.mjs:30:1'",
    "  failureType: 'testCodeFailure'",
    "  error: |-",
    "    Expected values to be strictly equal:",
    "    404 !== 200",
    "  code: 'ERR_ASSERTION'",
    "  name: 'AssertionError'",
    "  expected: 200",
    "  actual: 404",
    "  operator: 'strictEqual'",
    "  stack: |-",
    "    TestContext.<anonymous> (file:///app/test/kanbanApi.test.mjs:34:12)",
    "    at node:internal/test_runner/test:935:25",
    "  ...",
    "ok 3 - GET /api/kanban returns the board",
    "# fail 1",
  ].join("\n");
  const cause = rootCause(tap);
  for (const want of ["not ok 2 - POST /api/kanban", "actual: 404", "expected: 200", "kanbanApi.test.mjs:30", "404 !== 200"]) {
    assert.ok(cause.includes(want), `missing ${want} in:\n${cause}`);
  }
  assert.ok(!cause.includes("node:internal") && !cause.includes("ok 3"), cause);
  assert.equal(rootCause(cause), cause, "condensing twice changes nothing");
});

test("a correction is shown the files its error names and the files earlier attempts changed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctx-"));
  for (const f of ["src/kanban/store.ts", "src/server.ts", "test/kanbanApi.test.mjs", "src/planned.ts"]) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), "x");
  }
  const plan = { title: "t", filesToModify: ["src/planned.ts"], filesToCreate: [] as string[] };
  const err = "Type errors:\nsrc/kanban/store.ts(33,5): error TS2322: nope\nlocation: '/w/app/test/kanbanApi.test.mjs:30:1'\nsrc/missing.ts(1,1): error";
  const out = E.withContextFiles(plan, dir, ["src/server.ts", "src/planned.ts"], err);
  assert.deepEqual(out.filesToModify, ["src/planned.ts", "src/server.ts", "src/kanban/store.ts", "test/kanbanApi.test.mjs"]);
  assert.equal(E.withContextFiles(plan, dir, [], ""), plan, "nothing extra: the plan is unchanged");
});

test("every file of the merged change is pushed, including files only an earlier attempt wrote", async () => {
  newFeature();
  const broken = TAGS_SRC.replace("return [...set];\n  }\n  untag", "return [...set;\n  }\n  untag");
  // Attempt 1 writes the source (broken) and the tests; attempt 2 fixes only the source.
  gw.reply(planReply(), implReply({ "src/tags.mjs": broken, "test/tags.test.mjs": TAGS_TEST() }), implReply({ "src/tags.mjs": TAGS_SRC }), reviewReply());
  let pushed: string[] = [];
  const r = await E.runDelivery("test", deps({ pushFiles: async (_dir: string, files: string[]) => { pushed = files; return { success: true }; } }));
  assert.equal(r.status, "SUCCEEDED", r.error);
  assert.deepEqual([...pushed].sort(), ["src/tags.mjs", "test/tags.test.mjs"]);
});

test("client code with absolute URLs fails the /app mount check; server code and relative URLs pass", () => {
  const patch = [
    "diff --git a/public/todos/app.js b/public/todos/app.js",
    "+const res = await fetch(\"/api/kanban\");",
    "+const ok = await fetch(\"api/kanban\");",
    "+const cdn = await fetch(\"//cdn.example.com/x.js\");",
    "diff --git a/index.html b/index.html",
    "+<a href=\"/todos\">Todos</a>",
    "+<a href=\"todos/\">Todos</a>",
    "diff --git a/src/server.ts b/src/server.ts",
    "+app.use(\"/api/kanban\", kanbanRoutes); fetch(\"/x\")",
  ].join("\n");
  const hits = V.absoluteClientUrls(patch);
  assert.deepEqual(hits, ["public/todos/app.js: const res = await fetch(\"/api/kanban\");", "index.html: <a href=\"/todos\">Todos</a>"]);
  const ok = { passed: true, ran: true, output: "# tests 3\n# pass 3\n# fail 0" };
  const checks = { typescriptCheck: ok, buildCheck: ok, testCheck: ok };
  const diff = { files: [], sourceLines: 40, sourceFiles: ["public/todos/app.js"], testFiles: ["test/a.test.mjs"], testCasesAdded: 2, substantive: true, patch };
  const r = V.verifyChange({ diff, checks, baseline: { ...checks, testCheck: { passed: true, ran: true, output: "# tests 1\n# pass 1\n# fail 0" } }, plannedFiles: ["public/todos/app.js"], goalTexts: ["kanban"] });
  assert.equal(r.failure?.code, "absolute_urls");
  assert.equal(r.checks.find((c) => c.id === "mount_safe")!.passed, false);
});

// ---------- Evidence for the validation report (scripted gateway; no credits) ----------
// Writes the observed sequences to $EVOLVE_EVIDENCE_FILE when set.

test("evidence: retry scenarios A-D record their real sequences and delays", async () => {
  const evidence: Record<string, unknown> = {};
  const transitionsOf = (id: string) => states(id);
  const attemptsOf = (id: string) => (sqlite.prepare("SELECT attempt, operation, status, failure_class, substr(error, 1, 160) AS error FROM delivery_attempts WHERE iteration_id = ? ORDER BY rowid").all(id));

  // A. Gateway rate limiting: two 429s, then the gateway recovers. Real jitter draws.
  Budget.setPolicy({ maxCallsPerIteration: 10 });
  newFeature();
  const draws = [0.83, 0.27];
  let k = 0;
  gw.reply(planReply(), errorReply(429), errorReply(429), goodImpl(), reviewReply());
  const a = await E.runDelivery("test", deps({ rand: () => draws[k++ % draws.length] }));
  const caps = sleeps.map((_, i) => Math.min(900_000, 30_000 * 2 ** i));
  assert.equal(a.status, "SUCCEEDED", a.error);
  assert.equal(sleeps.length, 2, "one backoff per 429");
  sleeps.forEach((d, i) => assert.ok(d >= 0 && d <= caps[i], `delay ${d} within cap ${caps[i]}`));
  evidence.A_rate_limit_recovered = { status: a.status, delaysMs: [...sleeps], capsMs: caps, jitterDraws: draws, httpRequests: gw.requests, transitions: transitionsOf(a.iterationId) };

  // A2. Bounded: the gateway keeps answering 429; the breaker opens and a durable resume is scheduled.
  gw.reset(); sleeps = []; Budget.closeBreaker("test");
  sqlite.exec("DELETE FROM features; DELETE FROM milestones; DELETE FROM retry_schedule;"); repo = makeRepo();
  newFeature();
  gw.reply(planReply(), errorReply(429), errorReply(429), errorReply(429), errorReply(429), errorReply(429));
  const a2 = await E.runDelivery("test", deps({ rand: () => 0.5 }));
  const retry = R.nextRetry();
  assert.equal(a2.status, "RETRYING");
  assert.ok(retry && Date.parse(retry.due_at) > Date.now());
  evidence.A_rate_limit_bounded = { status: a2.status, delaysMs: [...sleeps], httpRequests: gw.requests, breaker: Budget.breakerStatus().view, durableRetryDueAt: retry!.due_at, transitions: transitionsOf(a2.iterationId) };

  // B. Implementation failure: a compile error, the engineer gets it and corrects it.
  // (A2 left the breaker open and a quota pause; an operator "resume" clears both.)
  (await import("../../src/llm/quota.ts")).clearQuotaPause();
  sqlite.exec("DELETE FROM llm_calls");
  gw.reset(); sleeps = []; Budget.closeBreaker("test");
  sqlite.exec("DELETE FROM features; DELETE FROM milestones; DELETE FROM retry_schedule;"); repo = makeRepo();
  newFeature();
  gw.reply(planReply(), implReply({ "src/tags.mjs": TAGS_SRC.replace("return [...set];\n  }\n  untag", "return [...set;\n  }\n  untag"), "test/tags.test.mjs": TAGS_TEST() }), goodImpl(), reviewReply());
  const b = await E.runDelivery("test", deps());
  assert.equal(b.status, "SUCCEEDED", b.error);
  const toldEngineer = gw.bodies[2];
  assert.match(toldEngineer, /error TS1005|SyntaxError/);
  evidence.B_implementation_failure = { status: b.status, attempts: attemptsOf(b.iterationId), engineerReceivedError: /error TS1005|SyntaxError/.test(toldEngineer), engineerReceivedStrategy: /Corrective strategy/.test(toldEngineer), transitions: transitionsOf(b.iterationId) };

  // C. Process interruption: an implement call never returns; "reboot"; the milestone resumes.
  gw.reset(); sleeps = [];
  sqlite.exec("DELETE FROM features; DELETE FROM milestones; DELETE FROM retry_schedule;"); repo = makeRepo();
  const fc = newFeature();
  gw.reply(planReply());
  void E.runDelivery("test", deps({ implement: () => new Promise(() => {}) as never }));
  await new Promise((r) => setTimeout(r, 1500));
  const live = sqlite.prepare("SELECT id, state, milestone_id FROM delivery_iterations ORDER BY started_at DESC LIMIT 1").get() as any;
  const recovered = E.recoverDelivery();
  gw.reply(goodImpl(), reviewReply());
  const c = await E.runDelivery("test", deps());
  assert.equal(c.status, "SUCCEEDED", c.error);
  assert.equal(c.milestoneId, live.milestone_id);
  evidence.C_interruption = { interruptedIteration: live.id, stateWhenInterrupted: live.state, recoveredOnBoot: recovered, interruptedEndedAs: S.currentState(live.id), resumedIteration: c.iterationId, resumedSameMilestone: c.milestoneId === live.milestone_id, replanned: false, httpRequestsTotal: gw.requests, featureStatus: B.getFeature(fc.id)!.status };

  sqlite.exec("DELETE FROM system_config WHERE key = 'budget_policy'");
  // D. Budget exhaustion: the run stops, keeps the work as a checkpoint, and does not claim success.
  gw.reset(); sleeps = [];
  sqlite.exec("DELETE FROM features; DELETE FROM milestones; DELETE FROM retry_schedule;"); repo = makeRepo();
  const fd = newFeature();
  Budget.setPolicy({ maxCallsPerIteration: 3 });
  gw.reply(planReply(), implReply({ "src/tags.mjs": TAGS_SRC, "test/tags.test.mjs": TAGS_TEST("[2]") }));
  const d = await E.runDelivery("test", deps());
  const md = B.getMilestones(fd.id)[0];
  assert.equal(d.status, "BUDGET_EXHAUSTED");
  evidence.D_budget_exhaustion = { status: d.status, error: d.error, milestoneStatus: md.status, checkpointSaved: !!md.partial_patch, checkpointBytes: md.partial_patch?.length ?? 0, merged: mainHas("src/tags.mjs"), httpRequests: gw.requests, transitions: transitionsOf(d.iterationId) };
  sqlite.exec("DELETE FROM system_config WHERE key = 'budget_policy'");

  if (process.env.EVOLVE_EVIDENCE_FILE) writeFileSync(process.env.EVOLVE_EVIDENCE_FILE, JSON.stringify(evidence, null, 2));
});

// ---------- Recovery loop (delivery-first) ----------

const BROKEN_SRC = TAGS_SRC.replace("return [...set];\n  }\n  untag", "return [...set;\n  }\n  untag");
const compileFail = () => implReply({ "src/tags.mjs": BROKEN_SRC, "test/tags.test.mjs": TAGS_TEST() });
const testFail = () => implReply({ "src/tags.mjs": TAGS_SRC, "test/tags.test.mjs": TAGS_TEST("[2]") });
const recoveryReply = (extra: Record<string, unknown> = {}) => okReply(JSON.stringify({
  diagnosis: "src/tags.mjs line 13: the array literal in tag() is never closed, so the module does not parse.",
  approach: "Rewrite tag() to build the set, then return [...set]; keep untag and search unchanged.",
  files: { create: [], modify: ["src/tags.mjs"] }, ...extra,
}));
const withEnv = async (env: Record<string, string>, fn: () => Promise<void>) => {
  Object.assign(process.env, env);
  try { await fn(); } finally { for (const k of Object.keys(env)) delete process.env[k]; }
};

test("R1. the reviewer rejects a change; the engineer fixes it from the findings and the reviewer approves", async () => {
  newFeature();
  gw.reply(planReply(), goodImpl(), reviewReply([true, false], false), goodImpl(), reviewReply());
  const r = await E.runDelivery("test", deps());
  assert.equal(r.status, "SUCCEEDED", r.error);
  const failed = sqlite.prepare("SELECT error FROM delivery_attempts WHERE iteration_id = ? AND status = 'failed'").get(r.iterationId) as any;
  assert.match(failed.error, /^(review_rejected|acceptance):/);
  assert.match(gw.bodies[3], /Bug in search/, "the engineer gets the reviewer's findings");
  assert.equal(states(r.iterationId).filter((s) => s === "CODE_REVIEW").length, 2, "the corrected diff is re-reviewed");
});

test("R2. the same failure twice brings in the recovery agent; its diagnosis drives the next attempt", async () => {
  newFeature();
  gw.reply(planReply(), compileFail(), compileFail(), recoveryReply(), goodImpl(), reviewReply());
  const r = await E.runDelivery("test", deps());
  assert.equal(r.status, "SUCCEEDED", r.error);
  const s = states(r.iterationId);
  assert.equal(s.filter((x) => x === "RECOVERY").length, 1, "one recovery round for one repeated failure");
  assert.ok(s.indexOf("RECOVERY") < s.lastIndexOf("IMPLEMENTATION_STARTED"));
  assert.match(gw.bodies[3], /CURRENT CODE:[\s\S]*--- src\/tags\.mjs/, "the recovery agent reads the actual source");
  assert.match(gw.bodies[3], /Attempt 1: compile[\s\S]*Attempt 2: compile/, "and the attempt history");
  assert.match(gw.bodies[4], /Recovery diagnosis: src\/tags\.mjs line 13[\s\S]*Required approach: Rewrite tag\(\)/, "the engineer is given the diagnosis and the new approach");
  assert.equal((sqlite.prepare("SELECT count(*) AS n FROM llm_calls WHERE iteration_id = ? AND agent = 'analyse'").get(r.iterationId) as any).n, 1, "the recovery request is budgeted like any other");
});

test("R3. a milestone too big to land is reduced to its smallest useful part, delivered, and the rest stays in the backlog", async () => {
  await withEnv({ EVOLVE_SCOPE_REDUCE_AFTER: "2" }, async () => {
    const f = newFeature();
    gw.reply(planReply(), compileFail(), testFail(), recoveryReply({
      reduce: {
        title: "Tag and untag notes", description: "Store tags per note (tag/untag) with tests; search comes next.",
        acceptance: ["Notes can be tagged and untagged"], files: { create: ["src/tags.mjs", "test/tags.test.mjs"], modify: [] },
        remaining: { title: "Search notes by tag", description: "Search over stored tags", acceptance: ["Notes can be searched by tag"] },
      },
    }), goodImpl(), reviewReply());
    const r = await E.runDelivery("test", deps());
    assert.equal(r.status, "SUCCEEDED", r.error);
    assert.ok(states(r.iterationId).includes("SCOPE_REDUCED"));
    const ms = B.getMilestones(f.id);
    assert.deepEqual(ms.map((m) => [m.seq, m.title, m.status]), [[1, "Tag and untag notes", "done"], [2, "Search notes by tag", "pending"]]);
    assert.deepEqual(JSON.parse(ms[1].acceptance!), ["Notes can be searched by tag"], "the remaining work keeps its criteria");
    assert.notEqual(B.getFeature(f.id)!.status, "completed", "the feature is not complete until the rest is delivered");
    assert.match(gw.bodies[3], /SMALLEST part of it that is still genuinely useful/);
    assert.match(gw.bodies[4], /Tag and untag notes/, "the engineer works on the reduced milestone");
  });
});

test("R4. when every recovery path fails the iteration is BLOCKED with the evidence, and nothing is merged", async () => {
  await withEnv({ EVOLVE_SCOPE_REDUCE_AFTER: "2", EVOLVE_MAX_CORRECTIONS: "3", EVOLVE_ATTEMPTS_AFTER_REDUCE: "1" }, async () => {
    const f = newFeature();
    gw.reply(planReply(), compileFail(), testFail(), recoveryReply({
      reduce: { title: "Tag notes", description: "tag/untag only", acceptance: ["Notes can be tagged and untagged"], files: { create: [], modify: [] }, remaining: { title: "Search", description: "", acceptance: [] } },
    }), compileFail());
    const r = await E.runDelivery("test", deps());
    assert.equal(r.status, "BLOCKED", r.error);
    assert.match(r.error!, /Blocked after 3 correction\(s\) and 1 recovery round/);
    assert.match(r.error!, /Recovery diagnosis: src\/tags\.mjs line 13/);
    assert.match(r.error!, /To continue: .*unblock/);
    const it = sqlite.prepare("SELECT status, state FROM delivery_iterations WHERE id = ?").get(r.iterationId) as any;
    assert.deepEqual([it.status, it.state], ["BLOCKED", "ITERATION_BLOCKED"]);
    assert.equal(B.getMilestones(f.id)[0].status, "blocked");
    assert.equal(B.getFeature(f.id)!.status, "blocked");
    assert.ok(!mainHas("src/tags.mjs"), "nothing merged");
  });
});

test("R4b. unblocking gives a blocked milestone a fresh allowance and new attempt numbers", async () => {
  await withEnv({ EVOLVE_SCOPE_REDUCE_AFTER: "2", EVOLVE_MAX_CORRECTIONS: "3", EVOLVE_ATTEMPTS_AFTER_REDUCE: "1" }, async () => {
    const f = newFeature();
    gw.reply(planReply(), compileFail(), testFail(), recoveryReply({
      reduce: { title: "Tag notes", description: "tag/untag only", acceptance: ["Notes can be tagged and untagged"], files: { create: [], modify: [] }, remaining: { title: "Search", description: "", acceptance: [] } },
    }), compileFail());
    const blocked = await E.runDelivery("test", deps());
    assert.equal(blocked.status, "BLOCKED", blocked.error);
    const m = B.getMilestones(f.id)[0];
    // A long failure history from earlier runs (past the lifetime cap), and a counter an older unblock reset to 0.
    const ins = sqlite.prepare("INSERT INTO delivery_attempts (id, iteration_id, milestone_id, attempt, operation, status, failure_class, error, started_at) VALUES (?, ?, ?, ?, 'implement', 'failed', 'correctable', 'tests: old', ?)");
    for (let i = 0; i < 20; i++) ins.run(`old-${i}`, blocked.iterationId, m.id, 100 + i, "2026-01-01T00:00:00.000Z");
    B.unblockFeature(f.id);
    sqlite.prepare("UPDATE milestones SET attempts = 0 WHERE id = ?").run(m.id);
    assert.equal(B.getMilestones(f.id)[0].status, "pending");

    gw.reply(goodImpl(), reviewReply());
    const r = await E.runDelivery("test", deps());
    assert.equal(r.status, "SUCCEEDED", r.error);
    const a = sqlite.prepare("SELECT attempt FROM delivery_attempts WHERE iteration_id = ? AND operation = 'implement'").get(r.iterationId) as any;
    assert.equal(a.attempt, 120, "numbering continues after the highest recorded attempt");
  });
});

test("R5. a page that answers 500 in the running app fails the runtime gate; the server's own error reaches the engineer", async () => {
  newFeature();
  let n = 0;
  const probeRuntime = async (_dir: string, paths: string[]) => {
    n++;
    assert.ok(paths.includes("/"));
    if (n === 2) return { ran: true, started: true, results: [{ path: "/", status: 500 }], log: "Error: ENOENT: no such file or directory, open '/app/dist/views/layout.html'\n    at file:///app/dist/server.js:21:14" };
    return { ran: true, started: true, results: [{ path: "/", status: 200 }], log: "" };
  };
  gw.reply(planReply(), goodImpl(), goodImpl(), reviewReply());
  const r = await E.runDelivery("test", deps({ probeRuntime }));
  assert.equal(r.status, "SUCCEEDED", r.error);
  assert.equal(n, 3, "baseline, the failing attempt, the fixed attempt");
  const failed = sqlite.prepare("SELECT error FROM delivery_attempts WHERE iteration_id = ? AND status = 'failed'").get(r.iterationId) as any;
  assert.match(failed.error, /^runtime: Requests to the running app failed:\nGET \/ → 500/);
  assert.match(gw.bodies[2], /ENOENT[^\n]*dist\/views\/layout\.html/, "the engineer sees the server error, not just 500");
  assert.equal(r.report!.checks.find((c) => c.id === "runtime")!.passed, true, "the delivered change has runtime evidence");
});

test("runtime probe: really starts the app under /app/ and requests its pages", async () => {
  const { probeRuntime, pathsToProbe, brokenPaths } = await import("../../src/delivery/runtime.ts");
  assert.deepEqual(pathsToProbe(["Pages at /tools/overview/ and /tools/calculator/ load", "see src/server.ts and /api/kanban", "route /notes/:id and /x:y"]), ["/", "/tools/overview/", "/tools/calculator/", "/api/kanban"], "route patterns (/notes/:id) are not requested");
  const dir = mkdtempSync(join(tmpdir(), "probe-"));
  writeFileSync(join(dir, "server.js"), `const http = require("http");
http.createServer((req, res) => {
  if (req.url === "/health") return res.end("ok");
  if (req.url === "/tools/a") { res.statusCode = 301; res.setHeader("Location", "/app/tools/a/"); return res.end(); }
  if (req.url === "/tools/a/") return res.end("page a");
  if (req.url === "/tools/gone/") { res.statusCode = 302; res.setHeader("Location", "/tools/nowhere/"); return res.end(); }
  if (req.url === "/tools/raw/") { res.setHeader("Content-Type", "text/html"); return res.end("<title>Tool – {{title}}</title><h1>{{ heading }}</h1><script>const t = '{{client}}';</script>"); }
  if (req.url === "/tools/ok/") { res.setHeader("Content-Type", "text/html; charset=utf-8"); return res.end("<html lang=en><title>Tool – Calculator</title><script>const tpl = '{{name}}';</script><p>Calculator</p>"); }
  if (req.url === "/loop/") { res.statusCode = 301; res.setHeader("Location", "/loop/"); return res.end(); }
  if (req.url === "/broken") { console.error("Error: ENOENT: no such file, open 'views/broken.html' base=" + process.env.BASE_PATH); res.statusCode = 500; return res.end(); }
  res.statusCode = req.url === "/" ? 200 : 404; res.end();
}).listen(Number(process.env.PORT));`);
  const p = await probeRuntime(dir, ["/", "/broken", "/missing"]);
  assert.equal(p.started, true, p.log);
  assert.deepEqual(p.results.map((r) => [r.path, r.status]), [["/", 200], ["/broken", 500], ["/missing", 404]]);
  assert.deepEqual(brokenPaths(p).map((r) => r.path), ["/broken", "/missing"]);
  assert.match(p.log, /ENOENT.*broken\.html' base=\/app\//, "server stderr is captured, and it ran under /app/");
  const r = await probeRuntime(dir, ["/tools/a", "/tools/gone/", "/loop/"]);
  assert.deepEqual(r.results.map((x) => [x.path, x.status, x.finalPath ?? null]), [["/tools/a", 200, "/tools/a/"], ["/tools/gone/", 404, "/tools/nowhere/"], ["/loop/", null, "/loop/"]], "redirects are followed (an /app/ prefix is stripped); a page is judged by where it ends up");
  assert.match(r.results[2].error!, /redirect loop/);
  assert.deepEqual(brokenPaths(r).map((x) => x.path), ["/tools/gone/", "/loop/"]);
  const t = await probeRuntime(dir, ["/tools/raw/", "/tools/ok/"]);
  assert.deepEqual(t.results[0].unfilled, ["{{title}}", "{{ heading }}"], "placeholders in a served page are caught; ones inside <script> are not");
  assert.equal(t.results[1].unfilled, undefined);
  assert.deepEqual(brokenPaths(t).map((x) => x.path), ["/tools/raw/"]);
  const none = await probeRuntime(mkdtempSync(join(tmpdir(), "probe-")), ["/"]);
  assert.equal(none.ran, false);
});

test("failure signatures ignore line numbers and worktree paths", () => {
  const a = E.failureSignature("compile", "src/server.ts(71,25): error TS2345: Argument of type 'string | string[]'");
  const b = E.failureSignature("compile", "src/server.ts(64,25): error TS2345: Argument of type 'string | string[]'");
  assert.equal(a, b);
  assert.notEqual(a, E.failureSignature("tests", "src/server.ts(64,25): error TS2345: Argument of type 'string | string[]'"));
  assert.equal(E.failureSignature("tests", "location: '/opt/x/worktrees/it-abc/evolving-app/test/a.mjs:5:1'"), E.failureSignature("tests", "location: '/opt/x/worktrees/it-zzz/evolving-app/test/a.mjs:5:1'"));
});
