import { test, before } from "node:test";
import assert from "node:assert/strict";
import { setupEnv } from "./helpers.ts";

setupEnv();
let B: typeof import("../../src/delivery/backlog.ts");
let sqlite: typeof import("../../src/db/index.ts").sqlite;

before(async () => {
  ({ sqlite } = await import("../../src/db/index.ts"));
  await import("../../src/db/migrate.ts").catch(() => undefined);
  B = await import("../../src/delivery/backlog.ts");
});

const spec = (title: string) => ({ title, description: "d", layers: ["backend"], subtasks: ["s"], acceptance: ["a"], testPlan: ["t"], files: { create: [], modify: [] } });

test("features blocked before the browser gate are unblocked once, and become selectable", () => {
  sqlite.exec("DELETE FROM features; DELETE FROM milestones; DELETE FROM system_config;");
  const f = B.createFeature({ title: "Kanban board with drag-and-drop", description: "Board with columns, cards and drag-and-drop, persisted.", source: "user" });
  const ms = B.saveMilestones(f.id, [spec("API scaffold"), spec("Minimal Kanban endpoint")]);
  B.completeMilestone(ms[0].id, "it1", "abc");
  B.blockMilestone(ms[1].id, "tests: POST /api/kanban expected 200, got 201");
  assert.equal(B.getFeature(f.id)!.status, "blocked");

  assert.deepEqual(B.unblockAfterBrowserGate("2999-01-01T00:00:00Z"), ["Kanban board with drag-and-drop"]);
  assert.equal(B.getFeature(f.id)!.status, "planned");
  assert.equal(B.getMilestone(ms[1].id)!.status, "pending");
  assert.equal(B.selectFeature("feature")?.feature.id, f.id, "picked again (no other active feature)");

  // Runs once: a feature blocked later stays blocked for an operator to look at.
  B.blockMilestone(ms[1].id, "blocked again");
  assert.deepEqual(B.unblockAfterBrowserGate("2999-01-01T00:00:00Z"), []);
  assert.equal(B.getFeature(f.id)!.status, "blocked");
});

test("features blocked after the cutoff are left alone", () => {
  sqlite.exec("DELETE FROM features; DELETE FROM milestones; DELETE FROM system_config;");
  const f = B.createFeature({ title: "Expense tracker", description: "Track expenses with budgets and charts.", source: "user" });
  const [m] = B.saveMilestones(f.id, [spec("Expenses API")]);
  B.blockMilestone(m.id, "x");
  assert.deepEqual(B.unblockAfterBrowserGate("2000-01-01T00:00:00Z"), []);
  assert.equal(B.getFeature(f.id)!.status, "blocked");
});
