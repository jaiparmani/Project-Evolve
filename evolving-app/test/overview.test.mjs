import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers/server.mjs';

test('overview page contains at least 10 tool links', async () => {
  const { base, stop } = await startServer();
  const res = await fetch(`${base}/tools/overview/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  const links = [...html.matchAll(/href="tools\/[^\"]+"/g)];
  assert.ok(links.length >= 10, `Expected at least 10 links, found ${links.length}`);
  // Shared layout header and footer must be present on the page
  assert.match(html, /<header>/);
  assert.match(html, /<footer>/);
  await stop();
});
