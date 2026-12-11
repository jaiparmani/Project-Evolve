/** Owner-only access to /app: signed session cookie, passkey ceremony endpoints, admin-token fallback. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "http";
import { setupEnv } from "./helpers.ts";

setupEnv({ EVOLVE_ADMIN_TOKEN: "owner-secret-token-123", RENDER_EXTERNAL_URL: "" });
let O: typeof import("../../src/web/owner.ts");
let server: Server; let base = "";

before(async () => {
  O = await import("../../src/web/owner.ts");
  const express = (await import("express")).default;
  const app = express();
  app.use("/app", O.ownerGate, (_req, res) => res.type("text").send("private app"));
  app.use("/auth", O.ownerRouter());
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  const a = server.address(); base = `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`;
});
after(() => server.close());

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

test("sessions: signed, expiring, tamper-proof", () => {
  const s = O.makeSession();
  assert.equal(O.validSession(s), true);
  assert.equal(O.validSession(s.slice(0, -2) + "xx"), false, "tampered signature");
  const [, rand, mac] = s.split(".");
  assert.equal(O.validSession(`${Date.now() + 9e12}.${rand}.${mac}`), false, "extended expiry without re-signing");
  assert.equal(O.validSession(O.makeSession(Date.now() - 31 * 86_400_000)), false, "expired after 30 days");
  assert.equal(O.validSession(undefined), false);
});

test("strangers: pages redirect to sign-in, the data API answers 401; install icons stay public", async () => {
  const page = await fetch(`${base}/app/tools/habits/`, { headers: { accept: "text/html" }, redirect: "manual" });
  assert.equal(page.status, 302);
  assert.equal(page.headers.get("location"), "/login?next=%2Fapp%2Ftools%2Fhabits%2F");
  const api = await fetch(`${base}/app/api/habits`);
  assert.equal(api.status, 401);
  assert.equal((await fetch(`${base}/app/icons/icon-192.png`)).status, 200);
});

test("admin token: wrong one refused, right one gives a session cookie that opens the app; Bearer works for scripts", async () => {
  assert.equal((await post("/auth/token", { token: "nope" })).status, 401);
  const ok = await post("/auth/token", { token: "owner-secret-token-123" });
  assert.equal(ok.status, 200);
  const cookie = ok.headers.get("set-cookie")!;
  assert.match(cookie, /evolve_owner=.+; Path=\/; Max-Age=2592000; HttpOnly; SameSite=Lax/);
  const app = await fetch(`${base}/app/api/habits`, { headers: { cookie: cookie.split(";")[0] } });
  assert.equal(await app.text(), "private app");
  assert.equal((await fetch(`${base}/app/x`, { headers: { authorization: "Bearer owner-secret-token-123" } })).status, 200);
});

test("passkeys: registration needs the token; options are bound to this site; sign-in needs a registered passkey", async () => {
  assert.equal((await post("/auth/passkey/register/options", { token: "wrong" })).status, 401);
  const r = await post("/auth/passkey/register/options", { token: "owner-secret-token-123" });
  assert.equal(r.status, 200);
  const o = await r.json() as { rp: { id: string }; challenge: string; user: { name: string } };
  assert.equal(o.rp.id, "127.0.0.1");
  assert.ok(o.challenge.length >= 16);
  const login = await post("/auth/passkey/login/options", {});
  assert.equal(login.status, 404, "no passkey registered yet");
  const bad = await post("/auth/passkey/register/verify", { response: { id: "x", rawId: "x", type: "public-key", response: { clientDataJSON: "e30", attestationObject: "AA" } } });
  assert.equal(bad.status, 400, "a forged attestation is rejected");
  const status = await (await fetch(`${base}/auth/status`)).json();
  assert.deepEqual(status, { enabled: true, signedIn: false, passkeys: 0 });
});

test("repeated wrong tokens are throttled", async () => {
  for (let i = 0; i < 12; i++) await post("/auth/token", { token: `bad-${i}` });
  assert.equal((await post("/auth/token", { token: "owner-secret-token-123" })).status, 429);
});

test("after sign-in, only app paths are allowed as the page to return to", () => {
  assert.equal(O.safeNext("/app/tools/habits/"), "/app/tools/habits/");
  assert.equal(O.safeNext("//evil.example/app/"), "/app/");
  assert.equal(O.safeNext("https://evil.example"), "/app/");
  assert.equal(O.safeNext("/api/evals/run"), "/app/");
});

test("the app never receives the owner's credentials", async () => {
  const { forwardableHeaders } = await import("../../src/deploy/child-app.ts");
  const h = forwardableHeaders({ authorization: "Bearer owner-secret-token-123", "x-admin-token": "t", cookie: "theme=dark; evolve_owner=abc.def; sid=1", accept: "text/html" });
  assert.deepEqual(h, { cookie: "theme=dark; sid=1", accept: "text/html" });
  assert.deepEqual(forwardableHeaders({ cookie: "evolve_owner=x" }), {});
});
