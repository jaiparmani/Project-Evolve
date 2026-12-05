import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./helpers/server.mjs";

let srv;
before(async () => { srv = await startServer(); });
after(() => srv?.stop());

test("health endpoint reports ok", async () => {
  const r = await fetch(`${srv.base}/health`);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).status, "ok");
});

test("todos page is served with the add form", async () => {
  const r = await fetch(`${srv.base}/todos`);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /<form/);
});

test("todo API creates, lists and toggles a todo", async () => {
  const created = await fetch(`${srv.base}/api/todos`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Write tests" }) });
  assert.equal(created.status, 201);
  const todo = await created.json();
  assert.ok(todo.id !== undefined);
  const list = await (await fetch(`${srv.base}/api/todos`)).json();
  assert.ok(Array.isArray(list) && list.some((t) => t.id === todo.id));
  const toggled = await fetch(`${srv.base}/api/todos/${todo.id}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ completed: !todo.completed }) });
  assert.equal(toggled.status, 200);
  assert.equal((await toggled.json()).completed, !todo.completed);
});
