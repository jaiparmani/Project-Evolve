/** Mission Control data, the digest text, and the Telegram push. */
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setupEnv } from "./helpers.ts";

setupEnv({ RENDER_EXTERNAL_URL: "https://evolve.example" });
let M: typeof import("../../src/notify/mission.ts");
let T: typeof import("../../src/notify/telegram.ts");
let sqlite: typeof import("../../src/db/index.ts").sqlite;

before(async () => {
  ({ sqlite } = await import("../../src/db/index.ts"));
  M = await import("../../src/notify/mission.ts");
  T = await import("../../src/notify/telegram.ts");
});

const now = new Date("2026-12-11T01:00:00Z");
beforeEach(() => {
  sqlite.exec("DELETE FROM features; DELETE FROM milestones; DELETE FROM delivery_iterations; DELETE FROM llm_calls; DELETE FROM eval_results; DELETE FROM system_config;");
  const t = "2026-12-11T00:00:00Z";
  sqlite.prepare("INSERT INTO features (id, title, description, status, created_at, started_at) VALUES ('f1', 'Habit tracker', 'd', 'active', ?, ?)").run(t, t);
  sqlite.prepare("INSERT INTO features (id, title, description, status, blocked_reason, created_at) VALUES ('f2', 'Kanban board', 'd', 'blocked', 'Milestone 2 blocked: tests expect 200, route returns 201', ?)").run(t);
  sqlite.prepare("INSERT INTO features (id, title, description, status, value_score, created_at) VALUES ('f3', 'Today home screen: habits and todos', 'd', 'proposed', 88, ?)").run(t);
  const ms = sqlite.prepare("INSERT INTO milestones (id, feature_id, seq, title, description, acceptance, status, created_at) VALUES (?, 'f1', ?, ?, 'd', '[]', ?, ?)");
  ms.run("m1", 1, "Create habits", "done", t); ms.run("m2", 2, "Yearly heatmap", "done", t); ms.run("m3", 3, "Manage habits", "pending", t);
  const verification = JSON.stringify({ checks: [
    { id: "reviewed", name: "Diff reviewed", passed: true, detail: "Approved (reviewers: gpt-oss-120b, gemini-3.8-flash)" },
    { id: "user_acceptance", name: "QA", passed: true, detail: "Passed: ok [browser journeys: 2/2 passed]" },
  ], diff: { files: [{ path: "public/tools/habits.js" }, { path: "src/views/tools/habits.html" }] } });
  sqlite.prepare("INSERT INTO delivery_iterations (id, trigger, feature_id, milestone_id, status, commit_sha, tests_added, tests_passed, criteria_total, criteria_passed, verification, started_at, finished_at) VALUES ('it1', 'schedule', 'f1', 'm2', 'SUCCEEDED', 'abcdef1234', 3, 40, 4, 4, ?, ?, ?)")
    .run(verification, t, "2026-12-11T00:20:00Z");
  const call = sqlite.prepare("INSERT INTO llm_calls (id, agent, model, attempt, status, estimated_cost, created_at) VALUES (?, ?, 'm', 1, 'ok', 0, ?)");
  for (let i = 0; i < 6; i++) call.run(`c${i}`, i < 2 ? "eval:review" : "implement", t);
  sqlite.prepare("INSERT INTO eval_results (id, run_id, case_id, agent, kind, passed, created_at) VALUES ('e1', 'r', 'c1', 'review', 'bug', 1, ?), ('e2', 'r', 'c2', 'review', 'bug', 0, ?), ('e3', 'r', 'c3', 'review', 'good', 1, ?)").run(t, t, t);
});

test("mission control: last run with its page link, live state, progress, next, blocked, spend, evals", () => {
  const mc = M.missionControl(now);
  assert.equal(mc.lastRun?.status, "SUCCEEDED");
  assert.equal(mc.lastRun?.url, "https://evolve.example/app/tools/habits/", "page derived from the files the change touched");
  assert.deepEqual(mc.lastRun?.reviewers, ["gpt-oss-120b", "gemini-3.8-flash"]);
  assert.equal(mc.lastRun?.qa?.journeys, "2/2");
  assert.equal(mc.live.state, "live");
  assert.deepEqual([mc.activeFeature?.done, mc.activeFeature?.total], [2, 3]);
  assert.equal(mc.nextUp[0].title, "Today home screen: habits and todos");
  assert.equal(mc.blocked[0].title, "Kanban board");
  assert.deepEqual(mc.today, { calls: 6, evalCalls: 2, tokens: 0, costUsd: 0 });
  assert.deepEqual(mc.evals[0], { agent: "review", passed: 2, scored: 3, bugs: 2, caught: 1, passRate: 67 });
});

test("digest text says what shipped, where, the checks, cost and agent quality", () => {
  sqlite.prepare("INSERT INTO system_config (key, value, updated_at) VALUES ('delivery_deploy_pending', '{\"sha\":\"abcdef1\"}', ?)").run(now.toISOString());
  const text = M.digestText(M.missionControl(now));
  assert.match(text, /✅ Shipped: Habit tracker — Yearly heatmap \(2\/3\)/);
  assert.match(text, /Waiting to deploy: https:\/\/evolve\.example\/app\/tools\/habits\//);
  assert.match(text, /40 tests pass · criteria 4\/4 · 2 reviewers agreed · browser journeys 2\/2/);
  assert.match(text, /Blocked: Kanban board — Milestone 2 blocked/);
  assert.match(text, /Today: 6 LLM calls \(2 evals\) · \$0\.00/);
  assert.match(text, /review 67% \(caught 1\/2\)/);
});

test("telegram: sends only when configured and the run did something; token never leaks into errors", async () => {
  assert.equal(await T.notifyAfterRun("SUCCEEDED"), false, "not configured");
  process.env.TELEGRAM_BOT_TOKEN = "123:secret"; process.env.TELEGRAM_CHAT_ID = "42";
  try {
    const sent: Array<{ url: string; body: { chat_id: string; text: string } }> = [];
    const fake = (async (url: string, init: { body: string }) => { sent.push({ url, body: JSON.parse(init.body) }); return new Response("{}", { status: 200 }); }) as unknown as typeof fetch;
    assert.equal(await T.sendTelegram("hello", fake), true);
    assert.equal(sent[0].url, "https://api.telegram.org/bot123:secret/sendMessage");
    assert.deepEqual([sent[0].body.chat_id, sent[0].body.text], ["42", "hello"]);
    assert.equal(await T.notifyAfterRun("NO_WORK"), false, "quiet days send nothing");
    const failing = (async () => { throw new Error("connect to bot123:secret failed"); }) as unknown as typeof fetch;
    assert.equal(await T.sendTelegram("x", failing), false);
  } finally { delete process.env.TELEGRAM_BOT_TOKEN; delete process.env.TELEGRAM_CHAT_ID; }
});
