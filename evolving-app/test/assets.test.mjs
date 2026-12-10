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

const pages = ["overview", "calculator", "pomodoro", "notes", "todos", "json-formatter", "habits"];

for (const page of pages) {
  test(`assets referenced by /tools/${page}/ load with correct content-type`, async () => {
    const pageUrl = `${base}/tools/${page}/`;
    const res = await fetch(pageUrl);
    assert.equal(res.status, 200);
    const html = await res.text();
    const baseHref = /<base\s+href="([^"]*)"/i.exec(html)?.[1] ?? "/";
    const resolveUrl = (u) => new URL(u, new URL(baseHref, pageUrl)).toString();

    const scripts = [...html.matchAll(/<script[^>]*\ssrc="([^"]+)"/gi)].map((m) => m[1]);
    const styles = [...html.matchAll(/<link\b[^>]*>/gi)]
      .map((m) => m[0])
      .filter((tag) => /rel="stylesheet"/i.test(tag))
      .map((tag) => /href="([^"]+)"/i.exec(tag)?.[1])
      .filter(Boolean);

    for (const src of scripts.filter((u) => !/^https?:/i.test(u))) {
      const r = await fetch(resolveUrl(src));
      assert.equal(r.status, 200, `script ${src} on ${page}`);
      assert.match(r.headers.get("content-type") ?? "", /javascript/, `script ${src} type`);
    }
    for (const href of styles.filter((u) => !/^https?:/i.test(u))) {
      const r = await fetch(resolveUrl(href));
      assert.equal(r.status, 200, `stylesheet ${href} on ${page}`);
      assert.match(r.headers.get("content-type") ?? "", /text\/css/, `stylesheet ${href} type`);
    }
  });
}

test("GET /tools/unknown/ is 404", async () => {
  const res = await fetch(`${base}/tools/unknown/`);
  assert.equal(res.status, 404);
});
