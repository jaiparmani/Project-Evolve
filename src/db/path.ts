import { resolve } from "path";

/**
 * Where the SQLite file lives. EVOLVE_DB_PATH overrides it (tests use a temp
 * file); an override also turns off the restore-from-git on boot, which would
 * otherwise overwrite it with the copy committed to the repo.
 */
export const dbPathOverridden = !!process.env.EVOLVE_DB_PATH;
export const dbPath = process.env.EVOLVE_DB_PATH
  ? resolve(process.env.EVOLVE_DB_PATH)
  : resolve(process.cwd(), "data", "evolve.db");
