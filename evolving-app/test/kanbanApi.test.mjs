import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./helpers/server.mjs";

test("GET /api/kanban returns JSON with exactly three columns, each containing an array of cards", async () => {
  const { base, stop } = await startServer();
  try {
    const res = await fetch(`${base}/api/kanban`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.ok(body, "response body should exist");
    assert.ok(Array.isArray(body.columns), "columns should be an array");
    assert.strictEqual(body.columns.length, 3, "should have exactly three columns");
    const titles = body.columns.map((c) => c.title);
    assert.ok(titles.includes("To Do"), "should have To Do column");
    assert.ok(titles.includes("In Progress"), "should have In Progress column");
    assert.ok(titles.includes("Done"), "should have Done column");
    for (const col of body.columns) {
      assert.ok(Array.isArray(col.cards), `column ${col.title} should have cards array`);
      assert.strictEqual(col.cards.length, 0, `column ${col.title} should start empty`);
    }
  } finally {
    await stop();
  }
});

test("POST /api/kanban creates a card in To Do column, returns 201 and updated board", async () => {
  const { base, stop } = await startServer();
  try {
    const res = await fetch(`${base}/api/kanban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Write tests" }),
    });
    assert.strictEqual(res.status, 201, "POST should return 201");
    const body = await res.json();
    assert.ok(Array.isArray(body.columns), "columns should be an array");
    assert.strictEqual(body.columns.length, 3, "should still have three columns");
    const todoCol = body.columns.find((c) => c.title === "To Do");
    assert.ok(todoCol, "To Do column should exist");
    assert.strictEqual(todoCol.cards.length, 1, "To Do should have one card");
    assert.strictEqual(todoCol.cards[0].text, "Write tests", "card text should match");
    assert.ok(todoCol.cards[0].id !== undefined, "card should have an id");
    const inProgress = body.columns.find((c) => c.title === "In Progress");
    assert.ok(inProgress, "In Progress column should exist");
    assert.strictEqual(inProgress.cards.length, 0, "In Progress should be empty");
    const done = body.columns.find((c) => c.title === "Done");
    assert.ok(done, "Done column should exist");
    assert.strictEqual(done.cards.length, 0, "Done should be empty");
  } finally {
    await stop();
  }
});