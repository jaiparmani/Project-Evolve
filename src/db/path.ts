import { join, resolve } from "path";
import { tmpdir } from "os";

/**
 * Where the SQLite file lives. EVOLVE_DB_PATH overrides it (tests use a temp
 * file); an override also turns off the restore-from-git on boot, which would
 * otherwise overwrite it with the copy committed to the repo.
 */
// Under the test runner a test that loads the DB before choosing a path must never
// touch the real data/evolve.db or restore from git (which also rewrites the local
// git identity and stages the backup): it gets a throwaway file instead.
const underTest = !!process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === "test";
export const dbPathOverridden = !!process.env.EVOLVE_DB_PATH || underTest;
export const dbPath = process.env.EVOLVE_DB_PATH
  ? resolve(process.env.EVOLVE_DB_PATH)
  : underTest
    ? join(tmpdir(), `evolve-test-${process.pid}.db`)
    : resolve(process.cwd(), "data", "evolve.db");
