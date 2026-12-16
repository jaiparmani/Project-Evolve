import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "../test/helpers/server.mjs";

await test("GET /api/kanban returns three empty columns", async () => {
  const { base, stop } = await startServer();
  try {
    const res = await fetch(`${base}/api/kanban`);
    assert.equal(res.status, 200, "status should be 200");
    const data = await res.json();
    assert.ok(Array.isArray(data.columns), "columns should be an array");
    assert.equal(data.columns.length, 3, "should have exactly three columns");
    data.columns.forEach((col) => {
      assert.ok(col.title, "column should have a title");
      assert.ok(Array.isArray(col.cards), "cards should be an array");
      assert.equal(col.cards.length, 0, "initially columns should be empty");
    });
  } finally {
    await stop();
  }
});

await test("POST /api/kanban creates a card in To Do column and returns updated board", async () => {
  const { base, stop } = await startServer();
  try {
    const postRes = await fetch(`${base}/api/kanban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Test card" })
    });
    assert.equal(postRes.status, 201, "POST should return 201");
    const boardAfter = await postRes.json();
    assert.equal(boardAfter.columns[0].cards.length, 1, "To Do column should contain the new card");
    assert.equal(boardAfter.columns[0].cards[0].text, "Test card");
    // Verify GET reflects the same state
    const getRes = await fetch(`${base}/api/kanban`);
    const boardNow = await getRes.json();
    assert.deepEqual(boardNow, boardAfter, "GET should return the updated board");
  } finally {
    await stop();
  }
});
