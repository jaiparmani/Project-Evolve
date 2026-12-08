import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./helpers/server.mjs";

test('navigation has ARIA attributes and script', async (t) => {
  const { base, stop } = await startServer();
  try {
    const res = await fetch(`${base}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('role="navigation"'), 'Missing navigation role');
    assert.ok(html.includes('aria-label="Toggle navigation"'), 'Missing toggle button ARIA');
    assert.ok(html.includes('<script src="tools/nav.js"></script>'), 'Missing nav script');
  } finally {
    await stop();
  }
});
