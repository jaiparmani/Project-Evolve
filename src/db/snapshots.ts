/**
 * Version snapshots: the app's files as they were after each cycle, for the
 * dashboard's version preview.
 *
 * Each distinct file content is stored once in snapshot_blobs (keyed by its
 * SHA-256); version_snapshots rows point at it through content_hash. Before
 * this, every cycle stored a full copy of every file: 16 MB of a 23 MB
 * database was copies of the same ~1 MB, and the whole file was uploaded to
 * GitHub on every backup. The legacy `content` column is NOT NULL, so new and
 * compacted rows keep it as an empty string.
 */
import { createHash } from "crypto";
import { nanoid } from "nanoid";
import { sqlite } from "./index.js";

export const hashContent = (content: string) => createHash("sha256").update(content).digest("hex");

export function saveSnapshot(cycleId: string, version: string, files: Array<{ path: string; content: string }>, createdAt = new Date().toISOString()) {
  const putBlob = sqlite.prepare("INSERT OR IGNORE INTO snapshot_blobs (hash, content, size) VALUES (?, ?, ?)");
  const putRow = sqlite.prepare("INSERT INTO version_snapshots (id, cycle_id, version, file_path, content, content_hash, created_at) VALUES (?, ?, ?, ?, '', ?, ?)");
  sqlite.transaction(() => {
    for (const f of files) {
      const hash = hashContent(f.content);
      putBlob.run(hash, f.content, Buffer.byteLength(f.content));
      putRow.run(nanoid(), cycleId, version, f.path, hash, createdAt);
    }
  })();
}

const SELECT_FILE = `SELECT v.id, v.cycle_id, v.version, v.file_path, coalesce(b.content, v.content) AS content, v.created_at
  FROM version_snapshots v LEFT JOIN snapshot_blobs b ON b.hash = v.content_hash`;

export function snapshotFiles(cycleId: string): Array<{ file_path: string; content: string }> {
  return sqlite.prepare(`SELECT file_path, content FROM (${SELECT_FILE}) WHERE cycle_id = ?`).all(cycleId) as Array<{ file_path: string; content: string }>;
}

export function snapshotFile(cycleId: string, filePath: string) {
  return (sqlite.prepare(`${SELECT_FILE} WHERE v.cycle_id = ? AND v.file_path = ? LIMIT 1`).get(cycleId, filePath) as
    { id: string; cycle_id: string; version: string; file_path: string; content: string; created_at: string } | undefined) ?? null;
}

export function snapshotVersions() {
  return sqlite.prepare("SELECT DISTINCT version, cycle_id, created_at FROM version_snapshots ORDER BY created_at DESC").all();
}

/**
 * Move legacy full-copy rows into snapshot_blobs, then VACUUM so the file
 * actually shrinks. Idempotent: rows already moved are skipped, and the
 * VACUUM only runs when something was moved.
 */
export function compactSnapshots(): { moved: number; bytesBefore: number; bytesAfter: number } {
  const pageBytes = () => {
    const r = sqlite.prepare("SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()").get() as { n: number };
    return r.n;
  };
  const before = pageBytes();
  const legacy = sqlite.prepare("SELECT id, content FROM version_snapshots WHERE content_hash IS NULL").all() as Array<{ id: string; content: string }>;
  if (!legacy.length) return { moved: 0, bytesBefore: before, bytesAfter: before };
  const putBlob = sqlite.prepare("INSERT OR IGNORE INTO snapshot_blobs (hash, content, size) VALUES (?, ?, ?)");
  const point = sqlite.prepare("UPDATE version_snapshots SET content_hash = ?, content = '' WHERE id = ?");
  sqlite.transaction(() => {
    for (const r of legacy) {
      const content = r.content ?? "";
      const hash = hashContent(content);
      putBlob.run(hash, content, Buffer.byteLength(content));
      point.run(hash, r.id);
    }
  })();
  sqlite.pragma("wal_checkpoint(TRUNCATE)");
  sqlite.exec("VACUUM");
  return { moved: legacy.length, bytesBefore: before, bytesAfter: pageBytes() };
}
