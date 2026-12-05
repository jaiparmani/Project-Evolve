import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./helpers/server.mjs";

test("GET /api/kanban returns board", async () => {
  const { base, stop } = await startServer();
  try {
    const res = await fetch(`${base}/api/kanban`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body.columns), "board should have columns array");
  } finally {
    await stop();
  }
});

test("POST /api/kanban adds card and returns updated board", async () => {
  const { base, stop } = await startServer();
  try {
    const postRes = await fetch(`${base}/api/kanban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Test card" })
    });
    assert.equal(postRes.status, 200);
    const board = await postRes.json();
    const todoCol = board.columns.find(c => c.id === "todo");
    assert.ok(todoCol, "Todo column should exist");
    const found = todoCol.cards.some(card => card.text === "Test card");
    assert.ok(found, "New card should be present in todo column");
  } finally {
    await stop();
  }
});
