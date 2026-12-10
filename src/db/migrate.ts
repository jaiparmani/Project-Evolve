import Database from "better-sqlite3";
import { existsSync, mkdirSync } from "fs";
import { dirname } from "path";
import { BASE_SQL, PHASE1_SQL, PHASE2_SQL, DELIVERY_SQL, EVAL_SQL, applySql } from "./sql.js";
import { dbPath } from "./path.js";

if (!existsSync(dirname(dbPath))) mkdirSync(dirname(dbPath), { recursive: true });

const sqlite = new Database(dbPath);
sqlite.pragma("journal_mode = WAL");
sqlite.pragma("foreign_keys = ON");

applySql(sqlite, BASE_SQL);
applySql(sqlite, PHASE1_SQL);
applySql(sqlite, PHASE2_SQL);
applySql(sqlite, DELIVERY_SQL);
applySql(sqlite, EVAL_SQL);

console.log("Database migrated successfully at", dbPath);
sqlite.close();
