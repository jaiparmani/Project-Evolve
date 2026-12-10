import { test, before } from "node:test";
import assert from "node:assert/strict";
import { setupEnv } from "./helpers.ts";

setupEnv();
let B: typeof import("../../src/delivery/backlog.ts");
let Bu: typeof import("../../src/agents/builder.ts");
let sqlite: typeof import("../../src/db/index.ts").sqlite;

before(async () => {
  ({ sqlite } = await import("../../src/db/index.ts"));
  await import("../../src/db/migrate.ts").catch(() => undefined);
  B = await import("../../src/delivery/backlog.ts");
  Bu = await import("../../src/agents/builder.ts");
});

const long = "A substantial multi-page feature with persistence, API, UI and tests across several files. ".repeat(4);

test("design system then Today are queued next, once, without duplicates", () => {
  sqlite.exec("DELETE FROM features; DELETE FROM milestones; DELETE FROM system_config;");
  assert.deepEqual(B.queueProductFoundations(), [], "no shell feature yet: nothing happens, no flag");
  const shell = B.createFeature({ title: "Shared app shell: navigation, design tokens and page layout", description: long, source: "user", scores: { userImpact: 6, productValue: 6, effortIterations: 4 } });
  const other = B.createFeature({ title: "Expense tracker with budgets", description: long, source: "user", scores: { userImpact: 9, productValue: 9, effortIterations: 4 } });
  sqlite.prepare("UPDATE features SET value_score = 60 WHERE id IN (?, ?)").run(shell.id, other.id);

  const changed = B.queueProductFoundations();
  assert.equal(changed.length, 2);
  assert.deepEqual(B.queueProductFoundations(), [], "idempotent");
  const today = B.findFeatureByTitle(B.TODAY_TITLE)!;
  assert.equal(sqlite.prepare("SELECT count(*) c FROM features WHERE title LIKE 'Today home screen%'").get().c, 1);
  assert.equal(B.getFeature(shell.id)!.value_score, 90);
  assert.equal(today.value_score, 88);
  assert.deepEqual(JSON.parse(today.dependencies!), [shell.id]);

  assert.equal(B.selectFeature("feature")?.feature.id, shell.id);
  B.setFeatureStatus(shell.id, "completed");
  assert.equal(B.selectFeature("feature")?.feature.id, today.id, "Today follows the design system");
});

test("engineer lessons: base rules plus extras from system_config (capped, junk ignored)", () => {
  sqlite.exec("DELETE FROM system_config WHERE key = 'engineer_lessons';");
  assert.match(Bu.lessonRules(), /trailing slash/);
  assert.match(Bu.lessonRules(), /src\/views\/layout\.html/);
  const extras = Array.from({ length: 25 }, (_, i) => `Lesson number ${i}`);
  sqlite.prepare("INSERT INTO system_config (key, value, updated_at) VALUES ('engineer_lessons', ?, ?)").run(JSON.stringify([...extras.slice(0, 3), 42, "", null]), new Date().toISOString());
  assert.deepEqual(Bu.extraLessons(), extras.slice(0, 3));
  assert.match(Bu.lessonRules(), /- Lesson number 2/);
  sqlite.prepare("UPDATE system_config SET value = ? WHERE key = 'engineer_lessons'").run(JSON.stringify(extras));
  assert.equal(Bu.extraLessons().length, 20);
  sqlite.prepare("UPDATE system_config SET value = 'not json' WHERE key = 'engineer_lessons'").run();
  assert.deepEqual(Bu.extraLessons(), []);
});
