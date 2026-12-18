import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./helpers/server.mjs";
import { promises as fs } from "fs";
import path from "path";

/** Helper to reset the persisted kanban file before each test suite runs */
async function resetKanbanData() {
  const dataFile = path.join(process.cwd(), "data", "kanban.json");
  const dir = path.dirname(dataFile);
  await fs.mkdir(dir, { recursive: true });
  const emptyBoard = {
    columns: [
      { title: "To Do", cards: [] },
      { title: "In Progress", cards: [] },
      { title: "Done", cards: [] },
    ],
  };
  await fs.writeFile(dataFile, JSON.stringify(emptyBoard, null, 2), "utf-8");
}

// Reset the persistence layer before each test case
await resetKanbanData();

test("GET /api/kanban returns JSON with exactly three columns, each containing an array of cards", async () => {
  const { base, stop } = await startServer();
  try {
    const res = await fetch(`${base}/api/kanban`);
    assert.strictEqual(res.status, 200);
    const board = await res.json();
    assert.ok(board, "board should be returned");
    assert.ok(Array.isArray(board.columns), "columns should be an array");
    assert.strictEqual(board.columns.length, 3, "should have exactly three columns");
    for (const col of board.columns) {
      assert.ok(Array.isArray(col.cards), "each column should have a cards array");
      assert.strictEqual(col.cards.length, 0, "columns should initially be empty");
      for (const card of col.cards) {
        assert.ok(typeof card.id === "string" || typeof card.id === "number", "card should have id");
        assert.ok(typeof card.text === "string", "card should have text");
      }
    }
  } finally {
    await stop();
  }
});

test("POST /api/kanban with { text } creates a card in To Do column, returns 201", async () => {
  const { base, stop } = await startServer();
  try {
    const res = await fetch(`${base}/api/kanban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Write tests" })
    });
    assert.strictEqual(res.status, 201, "POST should return 201");
    const board = await res.json();
    assert.ok(Array.isArray(board.columns), "columns should be an array");
    assert.strictEqual(board.columns.length, 3, "should have exactly three columns");

    const todoCol = board.columns.find(c => c.title && c.title.toLowerCase().includes("to do"));
    assert.ok(todoCol, "should have a To Do column");
    assert.strictEqual(todoCol.cards.length, 1, "To Do should have one card");
    assert.strictEqual(todoCol.cards[0].text, "Write tests");
    assert.ok(todoCol.cards[0].id, "card should have an id");

    const otherCols = board.columns.filter(c => c !== todoCol);
    for (const col of otherCols) {
      assert.strictEqual(col.cards.length, 0, `column ${col.title} should be empty`);
    }
  } finally {
    await stop();
  }
});
