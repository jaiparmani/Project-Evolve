import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { existsSync, mkdirSync } from "fs";
import { dirname } from "path";
import * as schema from "./schema.js";
import { restoreDb } from "./persist.js";
import { BASE_SQL, PHASE1_SQL, PHASE2_SQL, DELIVERY_SQL, EVAL_SQL, applySql } from "./sql.js";
import { dbPath, dbPathOverridden } from "./path.js";

if (!existsSync(dirname(dbPath))) {
  mkdirSync(dirname(dbPath), { recursive: true });
}

if (!dbPathOverridden) restoreDb();

export const sqlite: Database.Database = new Database(dbPath);
sqlite.pragma("journal_mode = WAL");
sqlite.pragma("foreign_keys = ON");
sqlite.pragma("busy_timeout = 5000");

// Idempotent schema: the DB file is restored from git at boot, so tables and
// columns added after it was created have to be created here.
try {
  applySql(sqlite, BASE_SQL);
  applySql(sqlite, PHASE1_SQL);
  applySql(sqlite, PHASE2_SQL);
  applySql(sqlite, DELIVERY_SQL);
  applySql(sqlite, EVAL_SQL);
} catch (e) {
  console.warn("schema bootstrap failed:", (e as Error).message);
}

// version_snapshots.content_hash points at snapshot_blobs (see db/snapshots.ts).
try {
  const cols = new Set((sqlite.prepare("PRAGMA table_info(version_snapshots)").all() as Array<{ name: string }>).map((c) => c.name));
  if (cols.size && !cols.has("content_hash")) sqlite.exec("ALTER TABLE version_snapshots ADD COLUMN content_hash TEXT");
} catch (e) {
  console.warn("version_snapshots migration failed:", (e as Error).message);
}

// milestones.scope_reduced: the recovery agent shrank this milestone once (never again, so scope can't shrink to nothing).
try {
  const cols = new Set((sqlite.prepare("PRAGMA table_info(milestones)").all() as Array<{ name: string }>).map((c) => c.name));
  if (cols.size && !cols.has("scope_reduced")) sqlite.exec("ALTER TABLE milestones ADD COLUMN scope_reduced INTEGER DEFAULT 0");
  // milestones.unblocked_at: an operator unblocked it; failures before this no longer count towards blocking it.
  if (cols.size && !cols.has("unblocked_at")) sqlite.exec("ALTER TABLE milestones ADD COLUMN unblocked_at TEXT");
} catch (e) {
  console.warn("milestones migration failed:", (e as Error).message);
}

const IDEA_COLUMNS: Record<string, string> = {
  source: "TEXT DEFAULT 'system'",
  analysis: "TEXT",
  queue_rank: "REAL",
  picked_cycle_id: "TEXT",
  updated_at: "TEXT",
  attempts: "INTEGER DEFAULT 0",
  kind: "TEXT",
  feature_id: "TEXT",
};
try {
  const cols = new Set((sqlite.prepare("PRAGMA table_info(ideas)").all() as Array<{ name: string }>).map((c) => c.name));
  if (cols.size) {
    for (const [name, type] of Object.entries(IDEA_COLUMNS)) {
      if (!cols.has(name)) sqlite.exec(`ALTER TABLE ideas ADD COLUMN ${name} ${type}`);
    }
  }
} catch (e) {
  console.warn("ideas column migration failed:", (e as Error).message);
}

export const db = drizzle(sqlite, { schema });
export { schema };
export type DB = typeof db;
