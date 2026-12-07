import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers/server.mjs';

test('Todos page contains add‑todo form', async (t) => {
  const { base, stop } = await startServer();
  const res = await fetch(`${base}/tools/todos/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(/id\s*=\s*"todo-form"/.test(html), 'Form with id="todo-form" should be present');
  await stop();
});