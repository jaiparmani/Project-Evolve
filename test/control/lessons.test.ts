/** Lessons from recovered failures join the engineer's rules only once the milestone ships. */
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setupEnv } from "./helpers.ts";

setupEnv();
let L: typeof import("../../src/delivery/lessons.ts");
let Builder: typeof import("../../src/agents/builder.ts");
let Recovery: typeof import("../../src/agents/recovery.ts");
let sqlite: typeof import("../../src/db/index.ts").sqlite;
before(async () => {
  ({ sqlite } = await import("../../src/db/index.ts"));
  L = await import("../../src/delivery/lessons.ts");
  Builder = await import("../../src/agents/builder.ts");
  Recovery = await import("../../src/agents/recovery.ts");
});
beforeEach(() => sqlite.exec("DELETE FROM system_config;"));

const LESSON = "Kanban routes return 201 on create; tests must assert the status the route actually sends.";

test("the recovery agent's lesson is parsed; blanks and fragments are dropped", () => {
  const d = Recovery.parseRecovery({ diagnosis: "test expects 200, route sends 201", approach: "assert 201 in test/kanban.test.mjs", lesson: LESSON }, "diagnose");
  assert.equal(d.lesson, LESSON);
  assert.equal(Recovery.parseRecovery({ diagnosis: "test expects 200, route sends 201", approach: "assert 201 in the test", lesson: "" }, "diagnose").lesson, undefined);
});

test("a lesson is a candidate until its milestone ships, then a standing rule (once)", () => {
  L.recordLessonCandidate("m1", LESSON);
  assert.ok(!Builder.lessonRules().includes("Kanban routes"), "not yet proven");
  assert.equal(L.promoteLesson("m2"), null, "another milestone shipping proves nothing");
  assert.equal(L.promoteLesson("m1"), LESSON);
  assert.ok(Builder.lessonRules().includes("Kanban routes return 201"));
  L.recordLessonCandidate("m3", LESSON.toUpperCase());
  assert.equal(L.promoteLesson("m3"), null, "duplicates are not added twice");
});

test("at most 20 lessons, newest first", () => {
  for (let i = 0; i < 25; i++) { L.recordLessonCandidate(`m${i}`, `Lesson number ${i} about something general enough`); L.promoteLesson(`m${i}`); }
  const saved = JSON.parse((sqlite.prepare("SELECT value FROM system_config WHERE key = 'engineer_lessons'").get() as { value: string }).value);
  assert.equal(saved.length, 20);
  assert.match(saved[0], /number 24/);
});
