import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./helpers/server.mjs";

let base;
let stop;

await before(async () => {
  const srv = await startServer();
  base = srv.base;
  stop = srv.stop;
});

after(async () => {
  await stop();
});

describe("Habits API", async () => {
  test("create, list, toggle on/off, delete flow", async () => {
    const uniqueName = `TestHabit-${Date.now()}`;
    // create
    let res = await fetch(`${base}/api/habits`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: uniqueName })
    });
    assert.equal(res.status, 201);
    const habit = await res.json();
    assert.equal(habit.name, uniqueName);
    const id = habit.id;

    // list
    res = await fetch(`${base}/api/habits`);
    assert.equal(res.status, 200);
    const list = await res.json();
    assert.ok(Array.isArray(list));
    assert.ok(list.some(h => h.id === id));

    // toggle on
    res = await fetch(`${base}/api/habits/${id}/toggle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({})
    });
    assert.equal(res.status, 200);
    const toggledOn = await res.json();
    const today = new Date().toISOString().slice(0, 10);
    assert.ok(toggledOn.completions.includes(today));

    // toggle off
    res = await fetch(`${base}/api/habits/${id}/toggle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({})
    });
    assert.equal(res.status, 200);
    const toggledOff = await res.json();
    assert.ok(!toggledOff.completions.includes(today));

    // delete
    res = await fetch(`${base}/api/habits/${id}`, { method: "DELETE" });
    assert.equal(res.status, 204);

    // verify deletion
    res = await fetch(`${base}/api/habits`);
    const afterDel = await res.json();
    assert.ok(!afterDel.some(h => h.id === id));
  });

  test("reject empty name", async () => {
    const res = await fetch(`${base}/api/habits`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "   " })
    });
    assert.equal(res.status, 400);
  });

  test("unknown id returns 404", async () => {
    const res = await fetch(`${base}/api/habits/unknown-id/toggle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({})
    });
    assert.equal(res.status, 404);
  });

  test("malformed date returns 400", async () => {
    // create a temporary habit first
    const createRes = await fetch(`${base}/api/habits`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "TmpHabit" })
    });
    const tmp = await createRes.json();
    const id = tmp.id;
    const res = await fetch(`${base}/api/habits/${id}/toggle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date: "2023-13-01" })
    });
    assert.equal(res.status, 400);
    // cleanup
    await fetch(`${base}/api/habits/${id}`, { method: "DELETE" });
  });

  test("streaks reported correctly after toggling yesterday and today", async () => {
    const uniqueName = `StreakHabit-${Date.now()}`;
    // create habit
    let res = await fetch(`${base}/api/habits`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: uniqueName })
    });
    assert.equal(res.status, 201);
    const habit = await res.json();
    const id = habit.id;

    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);

    // toggle yesterday
    res = await fetch(`${base}/api/habits/${id}/toggle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date: yesterday })
    });
    assert.equal(res.status, 200);

    // toggle today
    res = await fetch(`${base}/api/habits/${id}/toggle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date: today })
    });
    assert.equal(res.status, 200);

    // fetch list and verify streaks
    res = await fetch(`${base}/api/habits`);
    assert.equal(res.status, 200);
    const list = await res.json();
    const found = list.find(h => h.id === id);
    assert.ok(found, "Habit should be in list");
    assert.equal(found.currentStreak, 2);
    assert.equal(found.bestStreak, 2);

    // cleanup
    await fetch(`${base}/api/habits/${id}`, { method: "DELETE" });
  });
});
