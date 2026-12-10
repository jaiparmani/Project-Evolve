import { exec, execSync } from "child_process";
import { promisify } from "util";
import { existsSync, readFileSync, statSync, writeFileSync, renameSync, unlinkSync } from "fs";
import { gzipSync, gunzipSync } from "zlib";
import { createHash } from "crypto";
import { resolve } from "path";
import { childLogger } from "../core/logger.js";

const execAsync = promisify(exec);
const log = childLogger("db-persist");
const ROOT = resolve(process.cwd());
const DB_PATH = "data/evolve.db";
/** The backup is gzip-compressed (~7x smaller). The old uncompressed file is only a fallback for restore. */
const BACKUP_PATH = "data/evolve.db.gz";

function gitSync(cmd: string): string {
  try {
    return execSync(`git ${cmd}`, { cwd: ROOT, timeout: 30000, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }).trim();
  } catch (e: any) {
    const stderr = e.stderr?.toString?.()?.trim?.() || "";
    if (e.status === 0) return stderr;
    log.warn({ cmd, error: (stderr || e.message)?.slice(0, 200) }, "git command failed");
    return "";
  }
}

async function git(cmd: string): Promise<string> {
  try {
    const { stdout, stderr } = await execAsync(`git ${cmd}`, { cwd: ROOT, timeout: 30000 });
    return (stdout || stderr || "").trim();
  } catch (e: any) {
    const stderr = e.stderr?.toString?.()?.trim?.() || "";
    if (e.status === 0) return stderr;
    log.warn({ cmd, error: (stderr || e.message)?.slice(0, 200) }, "git command failed");
    return "";
  }
}

export function restoreDb(): void {
  log.info("Checking for persisted DB in git...");
  gitSync("config user.email \"evolve-bot@project-evolve.app\"");
  gitSync("config user.name \"Project Evolve Bot\"");

  const token = process.env.GITHUB_TOKEN;
  if (token) {
    const remoteUrl = gitSync("remote get-url origin");
    if (remoteUrl?.startsWith("https://") && !remoteUrl.includes("@")) {
      gitSync(`remote set-url origin ${remoteUrl.replace("https://", `https://${token}@`)}`);
    }
  }

  gitSync("fetch origin main --depth=1");

  // Always try to restore from git — the local DB is fresh/empty on Render redeploy
  const fileSize = (p: string) => { try { return statSync(p).size; } catch { return 0; } };
  const dbFullPath = resolve(ROOT, DB_PATH);
  const localSize = fileSize(dbFullPath);

  // Prefer the compressed backup; fall back to the old uncompressed file.
  const gzFullPath = resolve(ROOT, BACKUP_PATH);
  gitSync(`checkout origin/main -- ${BACKUP_PATH}`);
  let fromGz = false;
  if (fileSize(gzFullPath) > 20) {
    try {
      const raw = gunzipSync(readFileSync(gzFullPath));
      const tmp = dbFullPath + ".restore";
      writeFileSync(tmp, raw);
      for (const ext of ["-wal", "-shm"]) { try { unlinkSync(dbFullPath + ext); } catch { /* none */ } }
      renameSync(tmp, dbFullPath);
      fromGz = true;
    } catch (e) {
      log.warn({ error: (e as Error).message }, "Compressed DB backup unreadable — trying the uncompressed one");
    }
  }
  if (!fromGz) gitSync(`checkout origin/main -- ${DB_PATH}`);
  const restoredSize = fileSize(dbFullPath);
  if (fromGz) lastUploadedHash = hashFile(dbFullPath);

  if (restoredSize > 100) {
    log.info({ restoredSize, previousSize: localSize, compressed: fromGz }, "Restored DB from git");
  } else if (localSize > 0) {
    log.info({ localSize }, "Git DB was empty/missing — keeping local DB");
  } else {
    log.info("No persisted DB found — starting fresh");
  }
  syncAppFromRemote();
}

/**
 * The evolving app's code, like the DB, lives on an ephemeral disk: a free Render
 * instance that sleeps and wakes comes back with the code of its last deploy, and
 * every feature delivered since (pushed to GitHub with [skip render]) vanishes from
 * the running app — and the next milestone would be built on the stale code. So on
 * the host, bring evolving-app/ up to origin/main and record it as a local commit
 * (delivery worktrees branch from HEAD). Only on Render, or when asked for: on a
 * developer machine it would overwrite local edits.
 */
export function syncAppFromRemote(appRel = "evolving-app"): boolean {
  const enabled = process.env.EVOLVE_SYNC_APP_ON_BOOT === "true" || (process.env.RENDER === "true" && process.env.EVOLVE_SYNC_APP_ON_BOOT !== "false");
  if (!enabled) return false;
  const ok = (cmd: string) => { try { execSync(`git ${cmd}`, { cwd: ROOT, timeout: 30000, stdio: "pipe" }); return true; } catch { return false; } };
  if (!ok("rev-parse --verify origin/main")) { log.warn("origin/main not fetched; app code not synced"); return false; }
  if (!ok(`checkout origin/main -- ${appRel}`)) { log.warn("Could not check out the app's code from origin/main"); return false; }
  const changed = gitSync(`status --porcelain -- ${appRel}`);
  if (!changed) { log.info("App code already matches origin/main"); return false; }
  gitSync(`add -A -- ${appRel}`);
  gitSync(`commit -q -m "Sync ${appRel} from origin/main at boot [skip render]" -- ${appRel}`);
  log.info({ files: changed.split("\n").length }, "Synced the app's code from origin/main (deliveries made since the last deploy)");
  return true;
}

async function getRepoInfo(): Promise<{ owner: string; repo: string } | null> {
  const url = await git("remote get-url origin");
  log.info({ remoteUrl: url.replace(/\/\/[^@]+@/, "//***@") }, "Parsed remote URL");
  const match = url.match(/github\.com[/:]([^/]+)\/([^/.]+)/);
  if (match) return { owner: match[1], repo: match[2] };
  log.warn("Could not parse remote URL — using hardcoded repo info");
  return { owner: "jaiparmani", repo: "Project-Evolve" };
}

// ---------- Backup scheduling ----------
// The DB lives on Render's ephemeral disk and is restored from git on every
// boot, so anything not backed up before a restart is lost. But every upload
// is the whole file, and Render bills outbound bandwidth: uploading after
// every change used 17+ GB in three days. So:
//   - only changes worth keeping request a backup (cycles, idea and setting
//     changes, quota pauses); scheduler ticks and boot counters don't;
//   - requests are coalesced: at most one upload per EVOLVE_BACKUP_MIN_INTERVAL_MINUTES;
//   - a pending request is flushed when Render stops the instance;
//   - an upload is skipped when the file is unchanged since the last one;
//   - the file is gzip-compressed.
const MIN_GAP_MS = Math.max(1, Number(process.env.EVOLVE_BACKUP_MIN_INTERVAL_MINUTES) || 15) * 60_000;
const URGENT_GAP_MS = 60_000;
let backupChain: Promise<void> = Promise.resolve();
let backupTimer: ReturnType<typeof setTimeout> | null = null;
let pendingReason: string | null = null;
let lastUploadAt = 0;
let lastUploadedHash = "";

/** Tests only: route uploads to a stub instead of GitHub. Production never sets this. */
export const __backupTestHooks: { fetch?: typeof fetch; dbFile?: string } = {};

function hashFile(path: string): string {
  try { return createHash("sha256").update(readFileSync(path)).digest("hex"); } catch { return ""; }
}

/** Upload now if a backup is pending (deploys, shutdown). Serialised so two uploads never race. */
export function backupDb(reason = "after evolution cycle"): Promise<void> {
  if (backupTimer) { clearTimeout(backupTimer); backupTimer = null; }
  pendingReason = pendingReason ? pendingReason : reason;
  backupChain = backupChain.then(async () => {
    if (!pendingReason) return;
    const why = pendingReason;
    pendingReason = null;
    await backupDbNow(why);
  }).catch(() => {});
  return backupChain;
}

/**
 * Ask for a backup of a change worth keeping. Many requests become one
 * upload: it happens after `delayMs`, but never sooner than MIN_GAP_MS after
 * the previous upload.
 */
let backupDueAt = 0;
export function scheduleBackup(delayMs = 15_000, reason = "after idea changes", opts: { urgent?: boolean } = {}): void {
  pendingReason = pendingReason ?? reason;
  // Urgent (a setting changed through the API): don't wait out the full gap,
  // or a redeploy within it restores the old value. Still at most one a minute.
  const gap = opts.urgent ? Math.min(MIN_GAP_MS, URGENT_GAP_MS) : MIN_GAP_MS;
  const wait = Math.max(delayMs, lastUploadAt + gap - Date.now());
  if (backupTimer) {
    if (Date.now() + wait >= backupDueAt) return; // the scheduled one comes soon enough and includes this change
    clearTimeout(backupTimer);
  }
  backupDueAt = Date.now() + wait;
  backupTimer = setTimeout(() => { backupTimer = null; void backupDb(pendingReason || reason); }, wait);
  backupTimer.unref?.();
}

/**
 * Express middleware: after any successful change through the API (mode,
 * scheduler, budget, ideas…) schedule a backup, so a restart or redeploy
 * does not restore the old value. Backups stay coalesced and are skipped
 * when the DB is unchanged, so this costs little bandwidth.
 */
export function backupAfterChanges(
  req: { method: string; path?: string },
  res: { statusCode: number; on(event: "finish", cb: () => void): unknown },
  next: () => void,
): void {
  // The hourly scheduler tick is a POST but changes no settings; it backs up itself
  // when a run actually happened. Backing up every tick committed the DB 24×/day.
  const isTick = /^\/scheduler\/tick\/?$/.test(req.path ?? "");
  if (!isTick && req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
    res.on("finish", () => { if (res.statusCode < 400) scheduleBackup(15_000, "after settings change", { urgent: true }); });
  }
  next();
}

export function backupStatus() {
  return {
    pending: pendingReason,
    lastUploadAt: lastUploadAt ? new Date(lastUploadAt).toISOString() : null,
    minIntervalMinutes: MIN_GAP_MS / 60_000,
    scheduledIn: backupTimer ? "soon" : null,
    dueAt: backupTimer ? new Date(backupDueAt).toISOString() : null,
  };
}

let shutdownHooked = false;
/** Back up once more when the platform stops the process (redeploy, sleep, restart). */
export function backupOnShutdown(): void {
  if (shutdownHooked) return;
  shutdownHooked = true;
  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info({ signal }, "Shutting down — saving DB first");
    const timeout = new Promise<void>((r) => setTimeout(r, 25_000));
    // Only uploads if a change is waiting (see scheduleBackup).
    await Promise.race([pendingReason ? backupDb(pendingReason) : Promise.resolve(), timeout]);
    process.exit(0);
  };
  process.on("SIGTERM", () => { void stop("SIGTERM"); });
  process.on("SIGINT", () => { void stop("SIGINT"); });
}

async function backupDbNow(reason: string): Promise<void> {
  // A DB at EVOLVE_DB_PATH (tests, scratch runs) must never be pushed over the real backup.
  const hooked = !!__backupTestHooks.fetch;
  if (process.env.EVOLVE_DB_PATH && !hooked) return;
  const doFetch = __backupTestHooks.fetch ?? fetch;
  const dbFile = __backupTestHooks.dbFile ?? resolve(ROOT, DB_PATH);
  if (!existsSync(dbFile)) {
    log.warn("No DB file to back up");
    return;
  }

  const token = hooked ? "test" : process.env.GITHUB_TOKEN;
  if (!token) {
    log.warn("GITHUB_TOKEN not set — skipping DB backup");
    return;
  }

  const repoInfo = hooked ? { owner: "test", repo: "test" } : await getRepoInfo();
  if (!repoInfo) {
    log.warn("Could not parse GitHub repo from remote URL");
    return;
  }

  // Checkpoint WAL so the main .db file has all data
  try {
    const Database = (await import("better-sqlite3")).default;
    const tmpDb = new Database(dbFile, { readonly: false });
    tmpDb.pragma("wal_checkpoint(TRUNCATE)");
    tmpDb.close();
    log.info("WAL checkpointed before backup");
  } catch (e) {
    log.warn({ error: (e as Error).message }, "WAL checkpoint failed — backing up anyway");
  }

  const { owner, repo } = repoInfo;
  log.info({ owner, repo }, "Backing up DB via GitHub API...");

  const raw = readFileSync(dbFile);
  if (raw.length < 100) {
    log.warn({ size: raw.length }, "DB file appears empty/tiny — skipping backup");
    return;
  }
  const hash = createHash("sha256").update(raw).digest("hex");
  if (hash === lastUploadedHash) {
    log.info({ reason }, "DB unchanged since the last backup — not uploading");
    return;
  }
  const content = gzipSync(raw, { level: 9 }).toString("base64");
  log.info({ rawBytes: raw.length, uploadBytes: content.length, reason }, "Uploading compressed DB backup");
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${BACKUP_PATH}`;

  try {
    // Get current file SHA (needed for updates, 422 without it)
    let sha: string | undefined;
    const getRes = await doFetch(apiUrl, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github.v3+json",
      },
    });
    if (getRes.ok) {
      const data = await getRes.json() as { sha: string };
      sha = data.sha;
      log.info({ sha: sha.slice(0, 8) }, "Found existing DB on GitHub");
    } else {
      log.info({ status: getRes.status }, "No existing DB on GitHub — will create");
    }

    const putRes = await doFetch(apiUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github.v3+json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        message: `chore: persist DB ${reason} [skip render]`,
        content,
        branch: "main",
        ...(sha ? { sha } : {}),
        committer: { name: "Project Evolve Bot", email: "evolve-bot@project-evolve.app" },
      }),
    });

    lastUploadAt = Date.now(); // failed attempts also wait out the gap: no tight retry loop
    if (putRes.ok) {
      lastUploadedHash = hash;
      log.info("DB backed up to GitHub via API successfully");
    } else {
      const errText = await putRes.text();
      log.error({ status: putRes.status, error: errText.slice(0, 500) }, "GitHub API push failed — will retry after the backup interval");
      scheduleBackup(0, reason);
    }
  } catch (e) {
    lastUploadAt = Date.now();
    log.error({ error: (e as Error).message, stack: (e as Error).stack?.slice(0, 300) }, "DB backup failed — will retry after the backup interval");
    scheduleBackup(0, reason);
  }
}

export async function pushEvolvedFiles(appDir: string, filesChanged: string[]): Promise<{ success: boolean; error?: string }> {
  const token = process.env.GITHUB_TOKEN;
  if (!token) return { success: false, error: "GITHUB_TOKEN not set" };

  const repoInfo = await getRepoInfo();
  if (!repoInfo) return { success: false, error: "Could not determine repo" };

  const { owner, repo } = repoInfo;
  log.info({ owner, repo, files: filesChanged.length }, "Pushing evolved files via GitHub API");

  let pushed = 0;
  for (const file of filesChanged) {
    const filePath = resolve(appDir, file);
    if (!existsSync(filePath)) continue;

    const repoPath = `evolving-app/${file}`;
    const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${repoPath}`;
    const content = readFileSync(filePath).toString("base64");

    try {
      let sha: string | undefined;
      const getRes = await fetch(apiUrl, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github.v3+json" },
        signal: AbortSignal.timeout(10000),
      });
      if (getRes.ok) {
        sha = ((await getRes.json()) as { sha: string }).sha;
      }

      const putRes = await fetch(apiUrl, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github.v3+json", "Content-Type": "application/json" },
        body: JSON.stringify({
          message: `feat(evolve): update ${file} [auto-evolved] [skip render]`,
          content,
          branch: "main",
          ...(sha ? { sha } : {}),
          committer: { name: "Project Evolve Bot", email: "evolve-bot@project-evolve.app" },
        }),
        signal: AbortSignal.timeout(15000),
      });

      if (putRes.ok) {
        pushed++;
        log.info({ file: repoPath }, "Pushed evolved file");
      } else {
        const errText = await putRes.text();
        log.warn({ file: repoPath, status: putRes.status, error: errText.slice(0, 200) }, "Failed to push file");
      }
    } catch (e) {
      log.warn({ file: repoPath, error: (e as Error).message }, "Error pushing file");
    }
  }

  log.info({ pushed, total: filesChanged.length }, "Evolved files push complete");
  return { success: pushed > 0 };
}
