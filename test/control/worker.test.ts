import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "http";

// The Cloudflare cron Worker (cloudflare/scheduler-tick), run against a stub of the service.
let tick: (env: Record<string, string>, opts?: Record<string, unknown>) => Promise<{ status: number; body: any }>;
let server: Server;
let url = "";
let healthFailures = 0;
const seen: Array<{ path: string; auth?: string }> = [];

before(async () => {
  ({ tick } = await import("../../cloudflare/scheduler-tick/src/index.js" as string));
  server = createServer((req, res) => {
    seen.push({ path: req.url || "", auth: req.headers.authorization });
    if (req.url === "/health") {
      if (healthFailures > 0) { healthFailures--; res.writeHead(503); return res.end(); }
      res.writeHead(200); return res.end("ok");
    }
    if (req.url === "/api/scheduler/tick" && req.method === "POST") {
      if (req.headers.authorization !== "Bearer right") { res.writeHead(401); return res.end('{"code":"admin_token_required"}'); }
      res.writeHead(202, { "content-type": "application/json" });
      return res.end('{"status":"started"}');
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const a = server.address();
  url = `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`;
});
after(() => new Promise<void>((r) => server.close(() => r())));

const quiet = { sleep: async () => {}, log: () => {} };

test("wakes the service, then sends exactly one authenticated tick", async () => {
  seen.length = 0;
  healthFailures = 2;
  const r = await tick({ EVOLVE_URL: url + "/", EVOLVE_ADMIN_TOKEN: "right" }, quiet);
  assert.equal(r.status, 202);
  assert.equal(seen.filter((s) => s.path === "/health").length, 3);
  const ticks = seen.filter((s) => s.path === "/api/scheduler/tick");
  assert.equal(ticks.length, 1);
  assert.equal(ticks[0].auth, "Bearer right");
});

test("a wrong token fails loudly and is not retried", async () => {
  seen.length = 0;
  await assert.rejects(tick({ EVOLVE_URL: url, EVOLVE_ADMIN_TOKEN: "wrong" }, quiet), /EVOLVE_ADMIN_TOKEN/);
  assert.equal(seen.filter((s) => s.path === "/api/scheduler/tick").length, 1);
});

test("missing configuration is reported before any request", async () => {
  seen.length = 0;
  await assert.rejects(tick({ EVOLVE_URL: "", EVOLVE_ADMIN_TOKEN: "x" }, quiet), /EVOLVE_URL/);
  await assert.rejects(tick({ EVOLVE_URL: url, EVOLVE_ADMIN_TOKEN: "" }, quiet), /EVOLVE_ADMIN_TOKEN/);
  assert.equal(seen.length, 0);
});

test("gives up (without ticking) when the service never wakes", async () => {
  seen.length = 0;
  healthFailures = 100;
  await assert.rejects(tick({ EVOLVE_URL: url, EVOLVE_ADMIN_TOKEN: "right" }, quiet), /did not wake/);
  assert.equal(seen.filter((s) => s.path === "/api/scheduler/tick").length, 0);
  healthFailures = 0;
});
