import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers/server.mjs';

test('Pomodoro page contains timer controls', async (t) => {
  const { base, stop } = await startServer();
  const res = await fetch(`${base}/tools/pomodoro/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(/id\s*=\s*"start-btn"/.test(html), 'Start button should be present');
  assert.ok(/id\s*=\s*"pause-btn"/.test(html), 'Pause button should be present');
  assert.ok(/id\s*=\s*"reset-btn"/.test(html), 'Reset button should be present');
  await stop();
});