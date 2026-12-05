import type { Request, Response, NextFunction } from "express";
import { timingSafeEqual } from "crypto";
import { config } from "../core/config.js";

function tokenFrom(req: Request): string {
  const h = req.headers.authorization || "";
  if (h.startsWith("Bearer ")) return h.slice(7).trim();
  const x = req.headers["x-admin-token"];
  return typeof x === "string" ? x.trim() : "";
}

function same(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/**
 * Every request that changes something (anything but GET/HEAD/OPTIONS) needs
 * the admin token. Without EVOLVE_ADMIN_TOKEN configured, changes are allowed
 * only outside production, so a fresh deploy can't be driven by strangers.
 */
export function requireAdminForMutations(req: Request, res: Response, next: NextFunction) {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
  const expected = config.security.adminToken;
  if (!expected) {
    if (config.server.nodeEnv !== "production") return next();
    return res.status(403).json({ error: "Changes are disabled: set EVOLVE_ADMIN_TOKEN on the server to enable them.", code: "admin_token_unset" });
  }
  const got = tokenFrom(req);
  if (!got || !same(got, expected)) {
    return res.status(401).json({ error: "Admin token required", code: "admin_token_required" });
  }
  next();
}
