/** apple-health: linked habits are checked in from Health data; nothing is un-checked or double-counted. */
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setupEnv } from "./helpers.ts";

setupEnv({ APPLE_HEALTH_URL: "https://health.example/", APPLE_HEALTH_TOKEN: "ingest-secret" });
let H: typeof import("../../src/integrations/health.ts");
let sqlite: typeof import("../../src/db/index.ts").sqlite;
before(async () => { ({ sqlite } = await import("../../src/db/index.ts")); H = await import("../../src/integrations/health.ts"); });
beforeEach(() => { sqlite.exec("DELETE FROM system_config;"); H.clearHealthCache(); });

const now = new Date("2026-12-11T20:00:00Z");
const series = [{ date: "2026-12-09", steps: 12000 }, { date: "2026-12-10", steps: 9100, sleepHours: 6 }, { date: "2026-12-11", steps: 4000, exerciseMinutes: 45 }];
const fakeHealth = (seen: string[]) => (async (url: string, init: { headers: Record<string, string> }) => {
  seen.push(`${url} ${init.headers.authorization}`);
  return new Response(JSON.stringify(series), { status: 200 });
}) as unknown as typeof fetch;

function fakeApp(habits: Array<{ id: string; completions: string[] }>) {
  const calls: string[] = [];
  const api: import("../../src/integrations/health.ts").AppApi = async (method, path, body) => {
    calls.push(`${method} ${path}${body ? " " + JSON.stringify(body) : ""}`);
    if (method === "GET") return { status: 200, json: habits };
    const h = habits.find((x) => path.includes(x.id))!; h.completions.push((body as { date: string }).date);
    return { status: 200, json: h };
  };
  return { api, calls };
}

test("links are validated", () => {
  assert.throws(() => H.setHabitLinks([{ habitId: "h1", metric: "heartbeat", min: 1 }]), /metric must be one of/);
  assert.throws(() => H.setHabitLinks([{ habitId: "h1", metric: "steps", min: 0 }]), /positive/);
  assert.deepEqual(H.setHabitLinks([{ habitId: "h1", metric: "steps", min: 8000 }]), [{ habitId: "h1", metric: "steps", min: 8000 }]);
});

test("a habit is checked in on days the metric hit its target (today and yesterday), once", async () => {
  H.setHabitLinks([{ habitId: "walk", metric: "steps", min: 8000 }, { habitId: "gym", metric: "exerciseMinutes", min: 30 }]);
  const seen: string[] = [];
  const app = fakeApp([{ id: "walk", completions: [] }, { id: "gym", completions: ["2026-12-11"] }]);
  const done = await H.autofillHabits({ now, fetchImpl: fakeHealth(seen), api: app.api });
  assert.deepEqual(done, [{ habitId: "walk", date: "2026-12-10", metric: "steps", value: 9100 }], "4000 steps today is short; gym was already ticked");
  assert.equal(seen[0], "https://health.example/api/series Bearer ingest-secret");
  assert.deepEqual(app.calls.filter((c) => c.startsWith("POST")), ['POST /api/habits/walk/toggle {"date":"2026-12-10"}']);
  const again = await H.autofillHabits({ now, fetchImpl: fakeHealth(seen), api: app.api });
  assert.deepEqual(again, [], "never toggles a day that is already checked (toggle would un-check it)");
  assert.equal(seen.length, 1, "series cached between runs");
});

test("not configured or no links: nothing is fetched", async () => {
  const seen: string[] = [];
  assert.deepEqual(await H.autofillHabits({ now, fetchImpl: fakeHealth(seen), api: fakeApp([]).api }), []);
  assert.equal(seen.length, 0);
});
