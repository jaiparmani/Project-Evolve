import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./helpers/server.mjs";

const TOOLS = ["overview", "calculator", "pomodoro", "notes"];

test("each tool page returns 200 with shared layout", async (t) => {
  const { base, stop } = await startServer();
  try {
    for (const tool of TOOLS) {
      const res = await fetch(`${base}/tools/${tool}/`);
      assert.strictEqual(res.status, 200, `${tool} should return 200`);
      const html = await res.text();
      assert.ok(html.includes("<header>"), `${tool} should include shared layout header`);
      assert.ok(html.includes("<footer>"), `${tool} should include shared layout footer`);
      assert.ok(
        html.includes(`id="nav-${tool}" class="active"`),
        `${tool} nav link should have the active class`
      );
    }
  } finally {
    stop();
  }
});

test("navigation links receive active class on the current tool page only", async (t) => {
  const { base, stop } = await startServer();
  try {
    for (const current of TOOLS) {
      const res = await fetch(`${base}/tools/${current}/`);
      const html = await res.text();
      for (const tool of TOOLS) {
        if (tool === current) {
          assert.ok(
            html.includes(`id="nav-${tool}" class="active"`),
            `${tool} should be active on /tools/${current}/`
          );
        } else {
          assert.ok(
            !html.includes(`id="nav-${tool}" class="active"`),
            `${tool} should not be active on /tools/${current}/`
          );
        }
      }
    }
  } finally {
    stop();
  }
});

test("tool pages load without errors and contain valid shell markup", async (t) => {
  const { base, stop } = await startServer();
  try {
    for (const tool of TOOLS) {
      const res = await fetch(`${base}/tools/${tool}/`);
      assert.strictEqual(res.status, 200, `${tool} should return 200`);
      const html = await res.text();
      assert.ok(html.includes("<!DOCTYPE html>"), `${tool} should be an HTML document`);
      assert.ok(html.includes("<main>"), `${tool} should have a main element`);
      assert.ok(html.includes("</html>"), `${tool} should close the html element`);
      assert.ok(!html.includes("{{title}}"), `${tool} should not contain unfilled {{title}} placeholder`);
      assert.ok(!html.includes("{{content}}"), `${tool} should not contain unfilled {{content}} placeholder`);
    }
  } finally {
    stop();
  }
});