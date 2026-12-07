import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers/server.mjs';

test('JSON Formatter page contains textarea and format button', async (t) => {
  const { base, stop } = await startServer();
  const res = await fetch(`${base}/tools/json-formatter/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(/<textarea[^>]*id\s*=\s*"json-input"/.test(html), 'Textarea with id="json-input" should be present');
  assert.ok(/id\s*=\s*"format-btn"/.test(html), 'Format button should be present');
  await stop();
});