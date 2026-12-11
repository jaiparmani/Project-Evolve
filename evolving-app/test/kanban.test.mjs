import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./helpers/server.mjs";

test("GET /api/kanban returns three columns with empty cards arrays initially", async (t) => {
  const { base, stop } = await startServer();
  try {
    const res = await fetch(`${base}/api/kanban`);
    assert.strictEqual(res.status, 200);
    const board = await res.json();
    assert.strictEqual(board.columns.length, 3);
    const titles = board.columns.map((c) => c.title);
    assert.ok(titles.includes("To Do"));
    assert.ok(titles.includes("In Progress"));
    assert.ok(titles.includes("Done"));
    for (const col of board.columns) {
      assert.strictEqual(col.cards.length, 0, `column ${col.title} should start empty`);
    }
  } finally {
    await stop();
  }
});

test("POST /api/kanban adds a new card to To Do column and returns 201", async (t) => {
  const { base, stop } = await startServer();
  try {
    const res = await fetch(`${base}/api/kanban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "New feature" })
    });
    assert.strictEqual(res.status, 201);
    const board = await res.json();
    const todoCol = board.columns.find((c) => c.title === "To Do");
    assert.ok(todoCol);
    assert.strictEqual(todoCol.cards.length, 1);
    assert.strictEqual(todoCol.cards[0].text, "New feature");
    assert.ok(todoCol.cards[0].id);
  } finally {
    await stop();
  }
});