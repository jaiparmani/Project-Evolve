import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./helpers/server.mjs";

test("Kanban page loads and contains navigation link", async () => {
  const { base, stop } = await startServer();
  try {
    const res = await fetch(`${base}/tools/kanban/`);
    assert.strictEqual(res.status, 200, "Kanban page should return 200");
    const html = await res.text();
    // Verify that the navigation includes the Kanban link with aria-current="page"
    assert.ok(/<a[^>]*id="nav-kanban"[^>]*aria-current="page"/.test(html), "Nav includes Kanban link");
    // Verify that the board container exists
    assert.ok(/id="kanban-board"/.test(html), "Kanban board container should be present");
  } finally {
    await stop();
  }
});
