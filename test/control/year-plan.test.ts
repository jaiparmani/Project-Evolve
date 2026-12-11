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

const long = "A substantial multi-page feature with persistence, API, UI and tests across several files. ".repeat(4);
const seed = (title: string, score = 50) => {
  const f = B.createFeature({ title, description: long, source: "user", scores: { userImpact: 6, productValue: 6, effortIterations: 4 } });
  sqlite.prepare("UPDATE features SET value_score = ? WHERE id = ?").run(score, f.id);
  return f;
};
const flag = () => sqlite.prepare("SELECT 1 FROM system_config WHERE key = ?").get(B.YEAR_PLAN_FLAG);
const count = (like: string) => (sqlite.prepare("SELECT count(*) c FROM features WHERE title LIKE ?").get(like) as { c: number }).c;

test("year plan: waits for the shell feature, writes no flag", () => {
  sqlite.exec("DELETE FROM features; DELETE FROM milestones; DELETE FROM system_config;");
  seed("Expense and budget tracker with CSV");
  assert.deepEqual(B.queueYearPlanFeatures(), []);
  assert.equal(flag(), undefined);
});

test("year plan: rescoring, new features, demoted dashboards, idempotent", () => {
  sqlite.exec("DELETE FROM features; DELETE FROM milestones; DELETE FROM system_config;");
  const shell = seed("Shared app shell: navigation, design tokens and page layout", 90);
  const money = seed("Expense and budget tracker with budgets");
  const pwa = seed("Installable offline app (PWA)");
  const cal = seed("Calendar planner with events");
  const dash = [seed("Mission Control dashboard page", 60), seed("Feature backlog and iteration history dashboard", 60), seed("LLM usage, budget and system health dashboard", 60)];

  const changed = B.queueYearPlanFeatures();
  assert.ok(flag());
  assert.equal(changed.length, 3 + 2 + 3);
  assert.equal(B.getFeature(money.id)!.value_score, 80);
  assert.equal(B.getFeature(pwa.id)!.value_score, 78);
  assert.equal(B.getFeature(cal.id)!.value_score, 74);
  assert.match(B.getFeature(money.id)!.description, /paise/);
  assert.match(B.getFeature(pwa.id)!.description, /service worker/);
  assert.ok(JSON.parse(B.getFeature(money.id)!.acceptance!).length >= 3);
  for (const d of dash) assert.equal(B.getFeature(d.id)!.value_score, 35);

  const health = B.findFeatureByTitle("Health page: today's activity, sleep and a 7-day trend from Apple Health")!;
  const news = B.findFeatureByTitle("What's new page: every shipped feature with a link to try it")!;
  assert.equal(health.value_score, 76);
  assert.equal(news.value_score, 70);
  assert.deepEqual(JSON.parse(health.dependencies!), [shell.id]);
  assert.deepEqual(JSON.parse(news.dependencies!), [shell.id]);

  const total = count("%");
  assert.deepEqual(B.queueYearPlanFeatures(), [], "second run changes nothing");
  assert.equal(count("%"), total);
  assert.equal(count("Health page%"), 1);
  assert.equal(count("What's new%"), 1);
});
