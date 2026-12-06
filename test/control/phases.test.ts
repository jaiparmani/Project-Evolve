/**
 * The homepage shows each phase of an iteration with its output and logs.
 * buildPhases turns transitions, attempts and LLM requests into those phases.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPhases, type TransitionRow } from "../../src/delivery/phases.ts";
import { checkResults } from "../../src/delivery/engine.ts";

const T = (sec: number) => new Date(Date.UTC(2026, 11, 5, 17, 0, sec)).toISOString();
const tr = (sec: number, to: string, detail?: unknown): TransitionRow =>
  ({ from_state: null, to_state: to, at: T(sec), detail: detail === undefined ? null : typeof detail === "string" ? detail : JSON.stringify(detail) });

const failedThenDelivered: TransitionRow[] = [
  tr(0, "QUEUED", "schedule"),
  tr(1, "FEATURE_SELECTED", { feature: "Kanban board", reason: "Highest value" }),
  tr(20, "FEATURE_PLANNED", { milestones: ["Store and API", "Board UI"] }),
  tr(21, "MILESTONE_SELECTED", { milestone: "Store and API", seq: 1, attemptsSoFar: 0 }),
  tr(22, "IMPLEMENTATION_STARTED", { attempt: 1 }),
  tr(40, "IMPLEMENTATION_COMPLETED", { files: ["src/kanban/store.ts", "test/kanban.test.mjs"] }),
  tr(40, "TESTING"),
  tr(50, "VALIDATION_FAILED", { code: "compile", checks: ["Type check and build succeed"], results: checkResults([{ name: "Type check and build succeed", passed: false, detail: "error TS2345 in store.ts" }, { name: "Diff is small", passed: true, detail: "40 lines" }]) }),
  tr(50, "FAILURE_ANALYSIS", { code: "compile" }),
  tr(50, "CORRECTION", { strategy: "Fix the type errors", rootCause: "store.ts(3,1): error TS2345" }),
  tr(50, "RETRY", { correction: 1 }),
  tr(51, "IMPLEMENTATION_STARTED", { attempt: 2 }),
  tr(60, "IMPLEMENTATION_COMPLETED", { files: ["src/kanban/store.ts"] }),
  tr(60, "TESTING"),
  tr(70, "CODE_REVIEW", { results: checkResults([{ name: "Type check and build succeed", passed: true, detail: "ok" }]) }),
  tr(80, "ACCEPTANCE_CHECK", { criteria: [{ criterion: "Cards persist", passed: true, evidence: "test 3" }, { criterion: "Has UI", passed: false, evidence: "next milestone" }] }),
  tr(81, "COMMIT"),
  tr(85, "ITERATION_SUCCEEDED", { sha: "abcdef1234567", featureCompleted: false, pushed: true }),
];

test("a delivered iteration becomes named phases with output, in order", () => {
  const ps = buildPhases({
    status: "SUCCEEDED", state: "ITERATION_SUCCEEDED", transitions: failedThenDelivered,
    attempts: [{ attempt: 1, operation: "implement", status: "failed", failure_class: "correctable", error: "compile: Type errors: store.ts(3,1)", root_cause: null, strategy: null, started_at: T(22), finished_at: T(50) }],
    llm: [{ agent: "plan", model: "gpt-oss", status: "ok", http_status: 200, input_tokens: 100, output_tokens: 50, duration_ms: 18000, created_at: T(19) }],
  });
  assert.deepEqual(ps.map((p) => p.name), [
    "Choose feature", "Plan", "Implement · attempt 1", "Test · attempt 1", "Implement · attempt 2", "Test · attempt 2", "Review & acceptance", "Commit & merge", "Delivered",
  ]);
  const by = (n: string) => ps.find((p) => p.name === n)!;
  assert.deepEqual(by("Plan").output, ["1. Store and API", "2. Board UI", "Working on milestone 1: Store and API"]);
  assert.ok(by("Plan").logs.some((l) => /LLM plan .*150 tokens/.test(l.text)), "the planning request is logged under Plan");
  assert.equal(by("Implement · attempt 1").summary, "2 files changed");
  const t1 = by("Test · attempt 1");
  assert.equal(t1.status, "failed");
  assert.ok(t1.output.includes("✗ Type check and build succeed: error TS2345 in store.ts"));
  assert.ok(t1.output.includes("✓ Diff is small"));
  assert.ok(t1.output.some((o) => o.startsWith("Root cause: store.ts(3,1)")));
  assert.ok(t1.output.includes("Next attempt will: Fix the type errors"));
  assert.equal(by("Test · attempt 2").status, "done");
  assert.equal(by("Test · attempt 2").summary, "All checks passed");
  assert.equal(by("Review & acceptance").summary, "1 of 2 acceptance criteria met");
  assert.match(by("Commit & merge").summary, /Merged abcdef1234 and pushed/);
  assert.equal(by("Delivered").status, "done");
  assert.equal(by("Implement · attempt 1").durationMs, 18_000);
  assert.ok(ps.every((p) => p.logs.length > 0), "every phase has log lines");
});

test("the last phase of a live iteration is running; a reused plan says so", () => {
  const ps = buildPhases({
    status: "IMPLEMENTING", state: "IMPLEMENTATION_STARTED", now: T(100),
    transitions: [tr(0, "QUEUED", "manual"), tr(1, "FEATURE_SELECTED", { feature: "X", reason: "Continuing" }), tr(2, "MILESTONE_SELECTED", { milestone: "M2", seq: 2, attemptsSoFar: 3 }), tr(3, "IMPLEMENTATION_STARTED", { attempt: 1 })],
    attempts: [], llm: [{ agent: "implement", status: "pending", created_at: T(4) }],
  });
  const last = ps[ps.length - 1];
  assert.equal(last.name, "Implement · attempt 1");
  assert.equal(last.status, "running");
  assert.equal(last.durationMs, 97_000);
  assert.equal(last.finishedAt, null);
  assert.ok(last.logs.some((l) => /LLM implement · pending/.test(l.text) && l.level === "warn"));
  const plan = ps.find((p) => p.name === "Plan")!;
  assert.equal(plan.summary, "Reused the saved plan");
  assert.ok(plan.output[0].includes("(3 earlier attempts)"));
});

test("a stopped iteration marks the phase it stopped in as failed and shows why", () => {
  const ps = buildPhases({
    status: "BUDGET_EXHAUSTED", state: "BUDGET_EXHAUSTED", error: "Daily LLM request budget reached",
    transitions: [tr(0, "QUEUED"), tr(1, "FEATURE_SELECTED", { feature: "X" }), tr(2, "MILESTONE_SELECTED", { milestone: "M", seq: 1 }), tr(3, "IMPLEMENTATION_STARTED", { attempt: 1 }), tr(9, "BUDGET_EXHAUSTED", "Daily LLM request budget reached")],
    attempts: [], llm: [],
  });
  assert.equal(ps.find((p) => p.name === "Implement · attempt 1")!.status, "failed");
  const r = ps[ps.length - 1];
  assert.equal(r.name, "Stopped: LLM budget used up");
  assert.equal(r.status, "failed");
  assert.equal(r.summary, "Daily LLM request budget reached");
  assert.equal(r.logs[0].level, "warn");
});

test("check results stay short enough to keep in a transition", () => {
  const long = "x".repeat(5000);
  const r = checkResults(Array.from({ length: 12 }, (_, i) => ({ name: `check ${i}`, passed: i % 2 === 0, detail: `${long}\nmore` })));
  assert.ok(JSON.stringify({ code: "tests", results: r }).length < 8000);
  assert.equal(r[0].detail.length, 100);
  assert.equal(r[1].detail.length, 260);
});

test("recovery and scope reduction read as their own steps, and the summary counts the work", async () => {
  const { summarizeRecovery } = await import("../../src/delivery/phases.ts");
  const strategy = "Recovery diagnosis: views are read from dist/ but tsc does not copy them\nRequired approach: read templates from ../src/views\nFix the type errors.";
  const trs = [
    tr(0, "QUEUED", "schedule"), tr(1, "FEATURE_SELECTED", { feature: "Pages" }), tr(2, "MILESTONE_SELECTED", { milestone: "Routing", seq: 1 }),
    tr(3, "IMPLEMENTATION_STARTED", { attempt: 1 }), tr(10, "IMPLEMENTATION_COMPLETED", { files: ["src/server.ts"] }), tr(10, "TESTING"),
    tr(20, "VALIDATION_FAILED", { code: "runtime", checks: ["Runs and serves its pages"] }), tr(20, "FAILURE_ANALYSIS", { code: "runtime" }),
    tr(21, "RECOVERY", { mode: "diagnose", reason: "the same failure twice: runtime" }),
    tr(40, "CORRECTION", { strategy, rootCause: "GET /tools/x → 500" }), tr(40, "RETRY", { correction: 1 }),
    tr(41, "IMPLEMENTATION_STARTED", { attempt: 2 }), tr(50, "IMPLEMENTATION_COMPLETED", { files: ["src/server.ts"] }), tr(50, "TESTING"),
    tr(60, "VALIDATION_FAILED", { code: "tests", checks: ["Tests execute and pass"] }), tr(60, "FAILURE_ANALYSIS", { code: "tests" }),
    tr(61, "RECOVERY", { mode: "reduce", reason: "5 engineering attempts without a passing change" }),
    tr(80, "SCOPE_REDUCED", { milestone: "Overview page only", acceptance: ["/tools/overview/ loads"], remaining: "Other tool pages", remainingSeq: 2 }),
    tr(80, "CORRECTION", { strategy, rootCause: "x" }), tr(80, "RETRY", { correction: 2 }),
    tr(81, "IMPLEMENTATION_STARTED", { attempt: 3 }), tr(90, "ITERATION_BLOCKED", "Blocked after 3 correction(s) and 2 recovery round(s) in this run.\nLast failure: tests: x\nTo continue: unblock the feature from the dashboard."),
  ];
  const llm = [{ agent: "analyse", status: "ok", input_tokens: 1000, output_tokens: 500, created_at: T(30) }, { agent: "implement", status: "ok", input_tokens: 2000, output_tokens: 3000, created_at: T(5) }];
  const ps = buildPhases({ status: "BLOCKED", state: "ITERATION_BLOCKED", transitions: trs, attempts: [], llm });
  const names = ps.map((p) => p.name);
  assert.ok(names.includes("Recovery · diagnose") && names.includes("Recovery · reduce scope"), names.join(" | "));
  const diag = ps.find((p) => p.name === "Recovery · diagnose")!;
  assert.match(diag.summary, /^Diagnosis: views are read from dist/);
  assert.ok(diag.output.includes("New approach: read templates from ../src/views"));
  assert.ok(diag.logs.some((l) => /LLM analyse/.test(l.text)), "the recovery request is logged in its step");
  const red = ps.find((p) => p.name === "Recovery · reduce scope")!;
  assert.equal(red.summary, 'Reduced to "Overview page only"');
  assert.ok(red.output.includes("Kept for later as milestone 2: Other tool pages"));
  const end = ps[ps.length - 1];
  assert.equal(end.name, "Blocked: needs attention");
  assert.equal(end.status, "failed");
  assert.ok(end.output.some((o) => /To continue: unblock/.test(o)));

  const sm = summarizeRecovery(ps, llm);
  assert.equal(sm.implementAttempts, 3);
  assert.equal(sm.testFailures, 2);
  assert.equal(sm.recoveries, 2);
  assert.equal(sm.scopeReduced, true);
  assert.match(sm.latestFailure!, /Tests execute and pass/);
  assert.match(sm.latestDiagnosis!, /tsc does not copy them/);
  assert.equal(sm.latestAction, "read templates from ../src/views");
  assert.equal(sm.llmCalls, 2);
  assert.equal(sm.tokens, 6500);
  assert.equal(sm.durationMs, 90_000);
});

test("a test that loads the DB without choosing a path gets a throwaway file, never the repo's", async () => {
  const { dbPath, dbPathOverridden } = await import("../../src/db/path.ts");
  const { tmpdir } = await import("os");
  assert.ok(dbPath.startsWith(tmpdir()), dbPath);
  assert.equal(dbPathOverridden, true, "so the restore from git (git config, checkout of the backup) never runs");
});
