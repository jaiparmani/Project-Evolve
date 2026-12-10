/**
 * The child app's own server runs behind /app: pages, its /api/* (with request
 * bodies), the /app → /app/ redirect, restart after a crash, and the static
 * fallback when it is down. Uses a tiny stand-in server, no npm install.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, realpathSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createServer as netServer } from "net";
import type { Server } from "http";
import { setupEnv } from "./helpers.ts";

async function freePort(): Promise<number> {
  return new Promise((r) => { const s = netServer().listen(0, () => { const p = (s.address() as { port: number }).port; s.close(() => r(p)); }); });
}

const CHILD = `
import http from "http";
const base = process.env.BASE_PATH || "/";
http.createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200, { "content-type": "application/json" }); return res.end('{"status":"ok"}'); }
  if (req.url === "/crash") { res.end("bye"); setTimeout(() => process.exit(1), 10); return; }
  if (req.url === "/api/echo" && req.method === "POST") {
    let body = ""; req.on("data", (c) => body += c); req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ got: JSON.parse(body), base })); });
    return;
  }
  if (req.url === "/") { res.writeHead(200, { "content-type": "text/html" }); return res.end('<html><head><base href="' + base + '"></head><body>child home</body></html>'); }
  res.writeHead(404); res.end("nope");
}).listen(Number(process.env.PORT));
`;

let C: typeof import("../../src/deploy/child-app.ts");
let server: Server;
let url = "";
let appDir = "";

before(async () => {
  setupEnv({ DEPLOY_PORT: String(await freePort()) });
  appDir = realpathSync(mkdtempSync(join(tmpdir(), "child-app-")));
  writeFileSync(join(appDir, "package.json"), JSON.stringify({ name: "fake", type: "module" }));
  writeFileSync(join(appDir, "server.js"), CHILD);
  C = await import("../../src/deploy/child-app.ts");
  const express = (await import("express")).default;
  const app = express();
  app.use("/app", C.childAppProxy);
  app.use(express.json()); // as in the real server: after the proxy
  app.use("/app", (_req, res) => { res.type("text").send("static fallback"); });
  await new Promise<void>((r) => { server = app.listen(0, () => r()); });
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await C.stopChildApp();
  server.close();
});

test("without a running child, /app falls back to static files", async () => {
  const res = await fetch(`${url}/app/`);
  assert.equal(await res.text(), "static fallback");
});

test("the child serves /app/ with its base, and its API receives request bodies", async () => {
  const r = await C.startChildApp(appDir, "test", { skipBuild: true });
  assert.ok(r.ok, r.log);
  assert.equal(C.childAppStatus().running, true);

  const page = await (await fetch(`${url}/app/`)).text();
  assert.match(page, /child home/);
  assert.match(page, /<base href="\/app\/">/);

  const res = await fetch(`${url}/app/api/echo`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ card: "Test card" }) });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { got: { card: "Test card" }, base: "/app/" });
});

test("/app redirects to /app/ so relative URLs resolve under the mount", async () => {
  const res = await fetch(`${url}/app`, { redirect: "manual" });
  assert.equal(res.status, 301);
  assert.equal(res.headers.get("location"), "/app/");
});

test("a crashed child is restarted", async () => {
  await fetch(`${url}/app/crash`);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(C.childAppStatus().running, false);
  assert.match(C.childAppStatus().lastError ?? "", /exited/);
  const until = Date.now() + 15_000;
  while (!C.childAppStatus().running && Date.now() < until) await new Promise((r) => setTimeout(r, 250));
  assert.equal(C.childAppStatus().running, true, "restarted within the restart delay");
  assert.match(await (await fetch(`${url}/app/`)).text(), /child home/);
});

test("during a swap (deploy) requests wait and are served, never answered with the wrong thing", async () => {
  const deploying = C.startChildApp(appDir, "test deploy", { skipBuild: true });
  const res = await fetch(`${url}/app/`, { headers: { accept: "text/html" } });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /child home/);
  assert.ok((await deploying).ok);
});

test("a failing build keeps the running version serving", async () => {
  writeFileSync(join(appDir, "package.json"), JSON.stringify({ name: "fake", type: "module", scripts: { build: "node -e \"process.exit(1)\"" } }));
  try {
    const r = await C.startChildApp(appDir, "broken build");
    assert.equal(r.ok, false);
    assert.match(r.log, /previous version keeps serving/);
    assert.equal(C.childAppStatus().running, true);
    assert.match(await (await fetch(`${url}/app/`)).text(), /child home/);
  } finally {
    writeFileSync(join(appDir, "package.json"), JSON.stringify({ name: "fake", type: "module" }));
  }
});

test("once the child has been started, a stopped child answers 503 (HTML page or JSON), not static files", async () => {
  await C.stopChildApp();
  const page = await fetch(`${url}/app/tools/x/`, { headers: { accept: "text/html" } });
  assert.equal(page.status, 503);
  assert.match(page.headers.get("content-type") ?? "", /text\/html/);
  assert.match(await page.text(), /Starting the app/);
  const script = await fetch(`${url}/app/tools/x.js`, { headers: { accept: "*/*" } });
  assert.equal(script.status, 503);
  assert.match(script.headers.get("content-type") ?? "", /json/);
  assert.equal(script.headers.get("retry-after"), "5");
});

test("boot serves the last build at once, then rebuilds and swaps", async () => {
  const { mkdirSync } = await import("fs");
  mkdirSync(join(appDir, "node_modules"), { recursive: true });
  const r = await C.bootChildApp(appDir);
  assert.ok(r.ok, r.log);
  assert.match(r.log, /server\.js/);
  assert.match(await (await fetch(`${url}/app/`)).text(), /child home/);
  const until = Date.now() + 20_000; // let the background rebuild-and-swap finish
  while (Date.now() < until) { await new Promise((res) => setTimeout(res, 300)); if (C.childAppStatus().running) break; }
  assert.equal(C.childAppStatus().running, true);
});
