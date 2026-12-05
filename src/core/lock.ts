/**
 * DB-backed lease lock. Unlike the old in-memory `isRunning` flag it holds
 * across processes sharing the database (server + legacy worker, overlapping
 * deploys), and a crashed holder's lease simply expires.
 */
import { hostname } from "os";
import { nanoid } from "nanoid";
import { sqlite } from "../db/index.js";

/** Identity of this process as a lock holder. */
export const PROCESS_HOLDER = `${hostname()}:${process.pid}:${nanoid(6)}`;

export const ITERATION_LOCK = "iteration";

/**
 * Take the lock if it is free, expired, or already ours for this same run.
 * Atomic (one UPDATE). Another run in the same process (e.g. a retry tick while
 * a manual run is working) does not count as "ours".
 */
export function acquireLock(name: string, iterationId: string, leaseMs: number, holder = PROCESS_HOLDER): boolean {
  const now = new Date();
  const nowIso = now.toISOString();
  const until = new Date(now.getTime() + leaseMs).toISOString();
  sqlite.prepare("INSERT OR IGNORE INTO locks (name) VALUES (?)").run(name);
  const res = sqlite.prepare(
    `UPDATE locks SET holder = ?, iteration_id = ?, lease_until = ?, heartbeat_at = ?
     WHERE name = ? AND (holder IS NULL OR lease_until IS NULL OR lease_until < ? OR (holder = ? AND iteration_id = ?))`,
  ).run(holder, iterationId, until, nowIso, name, nowIso, holder, iterationId);
  return res.changes === 1;
}

/** Extend our lease (for this run, when given). Returns false if we no longer hold it. */
export function renewLock(name: string, leaseMs: number, holder = PROCESS_HOLDER, iterationId?: string): boolean {
  const now = new Date();
  const res = sqlite.prepare("UPDATE locks SET lease_until = ?, heartbeat_at = ? WHERE name = ? AND holder = ? AND (? IS NULL OR iteration_id = ?)")
    .run(new Date(now.getTime() + leaseMs).toISOString(), now.toISOString(), name, holder, iterationId ?? null, iterationId ?? null);
  return res.changes === 1;
}

/** Release the lock if we hold it (for this run, when given; another run's lock is left alone). */
export function releaseLock(name: string, holder = PROCESS_HOLDER, iterationId?: string): void {
  sqlite.prepare("UPDATE locks SET holder = NULL, iteration_id = NULL, lease_until = NULL WHERE name = ? AND holder = ? AND (? IS NULL OR iteration_id = ?)")
    .run(name, holder, iterationId ?? null, iterationId ?? null);
}

export interface LockInfo { holder: string | null; iterationId: string | null; leaseUntil: string | null; heartbeatAt: string | null; held: boolean }

export function lockStatus(name: string): LockInfo {
  const row = sqlite.prepare("SELECT holder, iteration_id, lease_until, heartbeat_at FROM locks WHERE name = ?").get(name) as
    { holder: string | null; iteration_id: string | null; lease_until: string | null; heartbeat_at: string | null } | undefined;
  const held = !!row?.holder && !!row.lease_until && row.lease_until > new Date().toISOString();
  return { holder: row?.holder ?? null, iterationId: row?.iteration_id ?? null, leaseUntil: row?.lease_until ?? null, heartbeatAt: row?.heartbeat_at ?? null, held };
}
