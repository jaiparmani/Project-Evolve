import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./helpers/server.mjs";

/**
 * Helper to fetch a URL and return { status, text }.
 */
async function fetchPage(base, path) {
  const resp = await fetch(new URL(path, base));
  const txt = await resp.text();
  return { status: resp.status, text: txt };
}

test("GET /tools/calculator/ returns 200 with layout and active nav", async (t) => {
  const { base, stop } = await startServer();
  const { status, text } = await fetchPage(base, "tools/calculator/");
  assert.equal(status, 200, "Status should be 200");
  assert.match(text, /<h1>Calculator<\/h1>/, "Calculator fragment present");
  assert.match(text, /id="nav-calculator" class="active"/, "Active class on calculator link");
  await stop();
});

test("GET /tools/overview/ returns 200 with layout and active nav", async (t) => {
  const { base, stop } = await startServer();
  const { status, text } = await fetchPage(base, "tools/overview/");
  assert.equal(status, 200, "Status should be 200");
  assert.match(text, /<h1>Overview<\/h1>/, "Overview fragment present");
  assert.match(text, /id="nav-overview" class="active"/, "Active class on overview link");
  await stop();
});

test("GET /tools/unknown/ returns 404", async (t) => {
  const { base, stop } = await startServer();
  const { status } = await fetchPage(base, "tools/unknown/");
  assert.equal(status, 404, "Status should be 404 for unknown tool");
  await stop();
});