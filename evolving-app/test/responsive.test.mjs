import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./helpers/server.mjs";

test('layout.css includes responsive media query', async (t) => {
  const { base, stop } = await startServer();
  try {
    const res = await fetch(`${base}/styles/layout.css`);
    assert.equal(res.status, 200);
    const css = await res.text();
    assert.ok(css.includes('@media (max-width: 600px)'), 'Responsive media query missing');
    assert.ok(css.includes('#nav-toggle'), 'Hamburger toggle CSS missing');
  } finally {
    await stop();
  }
});
