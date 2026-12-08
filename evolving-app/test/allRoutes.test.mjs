import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./helpers/server.mjs";

const toolPaths = [
  "/tools/overview/",
  "/tools/calculator/",
  "/tools/todos/",
  "/tools/pomodoro/",
  "/tools/json-formatter/",
  "/tools/notes/",
];

test('all tool routes return layout with header and footer', async (t) => {
  const { base, stop } = await startServer();
  try {
    for (const path of toolPaths) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 200, `Expected 200 for ${path}`);
      const html = await res.text();
      assert.ok(html.includes('<header>'), `Missing header in ${path}`);
      assert.ok(html.includes('<footer>'), `Missing footer in ${path}`);
    }
    // Regression API checks
    const apiRes = await fetch(`${base}/api/todos`);
    assert.equal(apiRes.status, 200, 'API /api/todos should respond 200');
    const kanbanRes = await fetch(`${base}/api/kanban`);
    assert.equal(kanbanRes.status, 200, 'API /api/kanban should respond 200');
    const healthRes = await fetch(`${base}/health`);
    assert.equal(healthRes.status, 200, 'Health endpoint should respond 200');
  } finally {
    await stop();
  }
});
