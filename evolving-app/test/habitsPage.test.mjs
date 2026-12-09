import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./helpers/server.mjs";

let base;
let stop;

await before(async () => {
  const srv = await startServer();
  base = srv.base;
  stop = srv.stop;
});

after(async () => {
  await stop();
});

test("GET /tools/habits/ renders page with form, list and script", async () => {
  const res = await fetch(`${base}/tools/habits/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<form[^>]*id="habit-form"/);
  assert.match(html, /id="habit-list"/);
  assert.match(html, /<script\s+src="tools\/habits\.js"><\/script>/);
});
