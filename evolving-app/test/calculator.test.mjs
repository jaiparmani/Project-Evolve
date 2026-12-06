import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers/server.mjs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

// Test the pure calculation function exported from the client module
test('calculator module add function works', async () => {
  const modulePath = resolve(fileURLToPath(import.meta.url), '../../public/tools/calculator.js');
  const calc = await import(modulePath);
  assert.equal(calc.add(2, 3), 5);
});

// Test that the calculator page can be fetched and contains the expected markup
test('calculator page loads script and contains UI', async () => {
  const { base, stop } = await startServer();
  const res = await fetch(`${base}/tools/calculator/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<script[^>]*src="tools\/calculator\.js"/);
  assert.match(html, /<input[^>]*id="a"/);
  // Shared layout header and footer must be present on the page
  assert.match(html, /<header>/);
  assert.match(html, /<footer>/);
  await stop();
});
