/**
 * Owner-only access to the app (/app/*): it holds personal data (habits, todos,
 * later money and health), and there is exactly one user.
 *
 * Sign-in is a passkey (WebAuthn: Face ID / Touch ID / device PIN). The first
 * passkey is registered with the admin token (EVOLVE_ADMIN_TOKEN), which also
 * works as a fallback sign-in, so losing a device never locks the owner out.
 * A session is a signed cookie (30 days). Scripts can send the admin token as
 * a Bearer header instead.
 *
 * The gate is on whenever EVOLVE_ADMIN_TOKEN is set; EVOLVE_OWNER_LOGIN=false
 * turns it off. Browser checks and QA run the app on its own port, so they are
 * not affected.
 */
import type { Request, Response, NextFunction, Router } from "express";
import express from "express";
import { createHmac, createHash, timingSafeEqual, randomBytes } from "crypto";
import {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import { sqlite } from "../db/index.js";
import { config } from "../core/config.js";
import { childLogger } from "../core/logger.js";

const log = childLogger("owner");
export const COOKIE = "evolve_owner";
const SESSION_DAYS = 30;
const PASSKEYS_KEY = "owner_passkeys";

export function ownerGateEnabled(): boolean {
  return !!config.security.adminToken && process.env.EVOLVE_OWNER_LOGIN !== "false";
}

// ---------- session cookie ----------

function sessionKey(): Buffer {
  const secret = process.env.EVOLVE_SESSION_SECRET || `owner-session:${config.security.adminToken}`;
  return createHash("sha256").update(secret).digest();
}
const sign = (payload: string) => createHmac("sha256", sessionKey()).update(payload).digest("base64url");

export function makeSession(now = Date.now()): string {
  const payload = `${now + SESSION_DAYS * 86_400_000}.${randomBytes(6).toString("base64url")}`;
  return `${payload}.${sign(payload)}`;
}

export function validSession(value: string | undefined, now = Date.now()): boolean {
  if (!value) return false;
  const i = value.lastIndexOf(".");
  if (i < 0) return false;
  const payload = value.slice(0, i), mac = value.slice(i + 1);
  const expected = sign(payload);
  if (mac.length !== expected.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return false;
  const exp = Number(payload.split(".")[0]);
  return Number.isFinite(exp) && exp > now;
}

function cookieFrom(req: Request): string | undefined {
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === COOKIE) return decodeURIComponent(v.join("="));
  }
  return undefined;
}

function setSession(req: Request, res: Response) {
  const secure = req.secure || req.headers["x-forwarded-proto"] === "https" || !!process.env.RENDER_EXTERNAL_URL;
  res.setHeader("Set-Cookie", `${COOKIE}=${encodeURIComponent(makeSession())}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`);
}

function sameToken(got: string): boolean {
  const expected = config.security.adminToken;
  if (!expected || !got) return false;
  const a = Buffer.from(got), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function bearer(req: Request): string {
  const h = req.headers.authorization || "";
  return h.startsWith("Bearer ") ? h.slice(7).trim() : "";
}

export function isOwner(req: Request): boolean {
  return validSession(cookieFrom(req)) || sameToken(bearer(req));
}

/** In front of /app: owners pass; pages redirect to sign-in; API calls get 401. */
export function ownerGate(req: Request, res: Response, next: NextFunction) {
  if (!ownerGateEnabled() || isOwner(req)) return next();
  // Install metadata and icons carry no personal data and are fetched without cookies.
  if (req.method === "GET" && /\.(webmanifest|png|svg|ico)$/i.test(req.path)) return next();
  const wantsPage = req.method === "GET" && /text\/html/.test(String(req.headers.accept || "")) && !req.path.startsWith("/api/");
  if (wantsPage) return res.redirect(302, `/login?next=${encodeURIComponent(req.originalUrl)}`);
  res.status(401).json({ error: "Sign in required", code: "owner_login_required" });
}

// ---------- passkeys ----------

interface SavedPasskey { id: string; publicKey: string; counter: number; transports?: string[]; createdAt: string; label?: string }

export function savedPasskeys(): SavedPasskey[] {
  try {
    const v = (sqlite.prepare("SELECT value FROM system_config WHERE key = ?").get(PASSKEYS_KEY) as { value: string } | undefined)?.value;
    const arr = v ? JSON.parse(v) : [];
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}
function savePasskeys(list: SavedPasskey[]) {
  sqlite.prepare("INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .run(PASSKEYS_KEY, JSON.stringify(list.slice(-10)), new Date().toISOString());
}

/** The site identity passkeys are bound to: the public URL on Render, else the request's host. */
function relyingParty(req: Request): { rpID: string; origin: string } {
  const base = process.env.RENDER_EXTERNAL_URL || process.env.EVOLVE_PUBLIC_URL;
  if (base) { const u = new URL(base); return { rpID: u.hostname, origin: u.origin }; }
  const host = String(req.headers.host || "localhost");
  return { rpID: host.split(":")[0], origin: `${req.protocol}://${host}` };
}

/** One pending challenge per purpose; a challenge is good for 5 minutes and used once. */
const challenges = new Map<string, { challenge: string; until: number }>();
function takeChallenge(kind: string): string | null {
  const c = challenges.get(kind);
  challenges.delete(kind);
  return c && c.until > Date.now() ? c.challenge : null;
}

/** Slows down guessing the admin token on the sign-in page. */
const failures: number[] = [];
function tooManyFailures(): boolean {
  const cutoff = Date.now() - 10 * 60_000;
  while (failures.length && failures[0] < cutoff) failures.shift();
  return failures.length >= 10;
}

export function ownerRouter(): Router {
  const r = express.Router();
  r.use(express.json({ limit: "64kb" }));

  r.get("/status", (req, res) => {
    res.json({ enabled: ownerGateEnabled(), signedIn: isOwner(req), passkeys: savedPasskeys().length });
  });

  // Register a passkey: needs the admin token (first device) or an existing session (more devices).
  r.post("/passkey/register/options", async (req, res) => {
    if (!isOwner(req) && tooManyFailures()) return res.status(429).json({ error: "Too many failed attempts. Try again in 10 minutes." });
    if (!isOwner(req) && !sameToken(String(req.body?.token ?? ""))) {
      failures.push(Date.now());
      return res.status(401).json({ error: "The admin token is needed to add the first passkey." });
    }
    const { rpID } = relyingParty(req);
    const options = await generateRegistrationOptions({
      rpName: "Project Evolve", rpID, userName: "owner", userDisplayName: "Owner",
      attestationType: "none",
      excludeCredentials: savedPasskeys().map((p) => ({ id: p.id, transports: p.transports as never })),
      authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
    });
    challenges.set("register", { challenge: options.challenge, until: Date.now() + 5 * 60_000 });
    res.json(options);
  });

  r.post("/passkey/register/verify", async (req, res) => {
    const challenge = takeChallenge("register");
    if (!challenge) return res.status(400).json({ error: "The request expired; try again." });
    const { rpID, origin } = relyingParty(req);
    try {
      const v = await verifyRegistrationResponse({ response: req.body?.response, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: false });
      if (!v.verified || !v.registrationInfo) return res.status(400).json({ error: "The passkey could not be verified." });
      const c = v.registrationInfo.credential;
      savePasskeys([...savedPasskeys().filter((p) => p.id !== c.id), {
        id: c.id, publicKey: Buffer.from(c.publicKey).toString("base64url"), counter: c.counter,
        transports: c.transports, createdAt: new Date().toISOString(), label: String(req.body?.label ?? "").slice(0, 60) || undefined,
      }]);
      log.info("Owner passkey registered");
      setSession(req, res);
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ error: `The passkey could not be verified: ${(e as Error).message.slice(0, 200)}` });
    }
  });

  r.post("/passkey/login/options", async (req, res) => {
    const keys = savedPasskeys();
    if (!keys.length) return res.status(404).json({ error: "No passkey is set up yet. Use the admin token to add one." });
    const { rpID } = relyingParty(req);
    const options = await generateAuthenticationOptions({ rpID, userVerification: "preferred", allowCredentials: keys.map((p) => ({ id: p.id, transports: p.transports as never })) });
    challenges.set("login", { challenge: options.challenge, until: Date.now() + 5 * 60_000 });
    res.json(options);
  });

  r.post("/passkey/login/verify", async (req, res) => {
    const challenge = takeChallenge("login");
    if (!challenge) return res.status(400).json({ error: "The request expired; try again." });
    const keys = savedPasskeys();
    const key = keys.find((p) => p.id === req.body?.response?.id);
    if (!key) return res.status(400).json({ error: "This passkey is not registered here." });
    const { rpID, origin } = relyingParty(req);
    try {
      const v = await verifyAuthenticationResponse({
        response: req.body.response, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: false,
        credential: { id: key.id, publicKey: new Uint8Array(Buffer.from(key.publicKey, "base64url")), counter: key.counter, transports: key.transports as never },
      });
      if (!v.verified) { failures.push(Date.now()); return res.status(401).json({ error: "Sign-in failed." }); }
      key.counter = v.authenticationInfo.newCounter;
      savePasskeys(keys);
      setSession(req, res);
      res.json({ ok: true });
    } catch (e) {
      failures.push(Date.now());
      res.status(401).json({ error: `Sign-in failed: ${(e as Error).message.slice(0, 200)}` });
    }
  });

  // Fallback: the admin token itself.
  r.post("/token", (req, res) => {
    if (tooManyFailures()) return res.status(429).json({ error: "Too many failed attempts. Try again in 10 minutes." });
    if (!sameToken(String(req.body?.token ?? ""))) { failures.push(Date.now()); return res.status(401).json({ error: "That token is not right." }); }
    setSession(req, res);
    res.json({ ok: true });
  });

  r.post("/logout", (_req, res) => {
    res.setHeader("Set-Cookie", `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
    res.json({ ok: true });
  });
  return r;
}

/** Only same-site paths are allowed as the page to return to after sign-in. */
export function safeNext(v: unknown): string {
  const s = typeof v === "string" ? v : "";
  return /^\/app(\/|$)/.test(s) && !s.startsWith("//") ? s : "/app/";
}
