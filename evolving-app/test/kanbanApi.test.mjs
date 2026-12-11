import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./helpers/server.mjs";

test("GET /api/kanban returns JSON with exactly three columns, each containing an array of cards", async (t) => {
  const { base, stop } = await startServer();
  try {
    const res = await fetch(`${base}/api/kanban`);
    assert.strictEqual(res.status, 200);
    const board = await res.json();
    assert.ok(Array.isArray(board.columns), "board.columns should be an array");
    assert.strictEqual(board.columns.length, 3, "should have exactly three columns");
    for (const col of board.columns) {
      assert.ok(col.title, "column should have a title");
      assert.ok(Array.isArray(col.cards), "column.cards should be an array");
      for (const card of col.cards) {
        assert.ok(card.id, "card should have an id");
        assert.ok(typeof card.text === "string", "card should have a text string");
      }
    }
  } finally {
    await stop();
  }
});

test("POST /api/kanban creates a card in To Do column, returns 201 and updated board", async (t) => {
  const { base, stop } = await startServer();
  try {
    const res = await fetch(`${base}/api/kanban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Write tests" })
    });
    assert.strictEqual(res.status, 201, "POST should return 201");
    const board = await res.json();
    assert.ok(Array.isArray(board.columns), "board.columns should be an array");
    const todoCol = board.columns.find((c) => c.title === "To Do");
    assert.ok(todoCol, "should have a To Do column");
    assert.strictEqual(todoCol.cards.length, 1, "To Do column should have one card");
    assert.strictEqual(todoCol.cards[0].text, "Write tests", "card text should match");
    assert.ok(todoCol.cards[0].id, "card should have an id");
  } finally {
    await stop();
  }
});