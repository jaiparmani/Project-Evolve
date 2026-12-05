import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "zlib";
import { readFileSync } from "fs";
import { setupEnv } from "./helpers.ts";

setupEnv({ EVOLVE_BACKUP_MIN_INTERVAL_MINUTES: "15" });
let Snap: typeof import("../../src/db/snapshots.ts");
let P: typeof import("../../src/db/persist.ts");
let sqlite: typeof import("../../src/db/index.ts").sqlite;

const uploads: Array<{ path: string; bytes: Buffer }> = [];
let failNext = false;
const fakeGitHub = (async (url: string, init?: { method?: string; body?: string }) => {
  if (init?.method !== "PUT") return new Response("{}", { status: 404 });
  if (failNext) { failNext = false; return new Response("boom", { status: 500 }); }
  const body = JSON.parse(init.body!);
  uploads.push({ path: new URL(url).pathname, bytes: Buffer.from(body.content, "base64") });
  return new Response("{}", { status: 201 });
}) as typeof fetch;

before(async () => {
  ({ sqlite } = await import("../../src/db/index.ts"));
  Snap = await import("../../src/db/snapshots.ts");
  P = await import("../../src/db/persist.ts");
  P.__backupTestHooks.fetch = fakeGitHub;
  P.__backupTestHooks.dbFile = process.env.EVOLVE_DB_PATH;
});

beforeEach(() => { uploads.length = 0; sqlite.exec("DELETE FROM version_snapshots; DELETE FROM snapshot_blobs;"); });

const legacyRow = (id: string, cycle: string, path: string, content: string) =>
  sqlite.prepare("INSERT INTO version_snapshots (id, cycle_id, version, file_path, content, created_at) VALUES (?, ?, '1.0.0', ?, ?, ?)")
    .run(id, cycle, path, content, new Date().toISOString());

test("snapshots store each distinct file content once", () => {
  const big = "x".repeat(50_000);
  Snap.saveSnapshot("c1", "1.0.1", [{ path: "index.html", content: big }, { path: "a.js", content: "a" }]);
  Snap.saveSnapshot("c2", "1.0.2", [{ path: "index.html", content: big }, { path: "a.js", content: "b" }]);
  assert.equal((sqlite.prepare("SELECT count(*) AS n FROM snapshot_blobs").get() as { n: number }).n, 3);
  assert.equal(Snap.snapshotFile("c2", "index.html")?.content, big);
  assert.equal(Snap.snapshotFile("c2", "a.js")?.content, "b");
  assert.deepEqual(Snap.snapshotFiles("c1").map((f) => f.file_path).sort(), ["a.js", "index.html"]);
});

test("compaction moves old full copies into blobs without changing what is read back", () => {
  legacyRow("r1", "old1", "index.html", "<h1>v1</h1>");
  legacyRow("r2", "old2", "index.html", "<h1>v1</h1>");
  legacyRow("r3", "old2", "app.js", "console.log(1)");
  const r = Snap.compactSnapshots();
  assert.equal(r.moved, 3);
  assert.equal(Snap.compactSnapshots().moved, 0, "running again does nothing");
  assert.equal(Snap.snapshotFile("old2", "index.html")?.content, "<h1>v1</h1>");
  assert.equal(Snap.snapshotFile("old2", "app.js")?.content, "console.log(1)");
  assert.equal((sqlite.prepare("SELECT count(*) AS n FROM version_snapshots WHERE content != ''").get() as { n: number }).n, 0);
  assert.equal((sqlite.prepare("SELECT count(*) AS n FROM snapshot_blobs").get() as { n: number }).n, 2);
});

test("a backup uploads the gzip-compressed DB to data/evolve.db.gz", async () => {
  sqlite.prepare("INSERT INTO system_config (key, value, updated_at) VALUES ('t1', 'x', ?)").run(new Date().toISOString());
  await P.backupDb("test");
  assert.equal(uploads.length, 1);
  assert.match(uploads[0].path, /data\/evolve\.db\.gz$/);
  const raw = gunzipSync(uploads[0].bytes);
  assert.deepEqual(raw.subarray(0, 15).toString(), "SQLite format 3");
  assert.ok(uploads[0].bytes.length < readFileSync(process.env.EVOLVE_DB_PATH!).length);
});

test("an unchanged DB is not uploaded again", async () => {
  await P.backupDb("again");
  assert.equal(uploads.length, 0);
});

test("nothing is uploaded when no backup was asked for", async () => {
  sqlite.prepare("INSERT INTO system_config (key, value, updated_at) VALUES ('t2', 'x', ?)").run(new Date().toISOString());
  // The shutdown path only flushes a pending request; with none pending, no upload.
  assert.equal(P.backupStatus().pending, null);
});

test("many backup requests within the interval become one later upload", async () => {
  sqlite.prepare("INSERT INTO system_config (key, value, updated_at) VALUES ('t3', 'x', ?)").run(new Date().toISOString());
  for (let i = 0; i < 20; i++) P.scheduleBackup(0, `change ${i}`);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(uploads.length, 0, "the last upload was moments ago, so this waits for the 15-minute gap");
  assert.ok(P.backupStatus().pending);
  await P.backupDb("flush");
  assert.equal(uploads.length, 1, "flushed as a single upload");
  assert.equal(P.backupStatus().pending, null);
});

test("a failed upload stays pending and is not retried in a tight loop", async () => {
  sqlite.prepare("INSERT INTO system_config (key, value, updated_at) VALUES ('t4', 'x', ?)").run(new Date().toISOString());
  failNext = true;
  P.scheduleBackup(0, "will fail");
  await P.backupDb("will fail");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(uploads.length, 0);
  assert.ok(P.backupStatus().pending, "still waiting to be backed up");
  await P.backupDb("retry");
  assert.equal(uploads.length, 1);
});

test("a successful API change (e.g. the mode) is queued for backup; reads and refused changes are not", async () => {
  await P.backupDb("clear pending");
  const fakeRes = (statusCode: number) => {
    let cb: () => void = () => {};
    return { statusCode, on: (_e: "finish", f: () => void) => { cb = f; }, finish: () => cb() };
  };
  for (const [method, status] of [["GET", 200], ["PUT", 401], ["POST", 400]] as const) {
    const res = fakeRes(status);
    P.backupAfterChanges({ method }, res, () => {});
    res.finish();
    assert.equal(P.backupStatus().pending, null, `${method} ${status} must not queue a backup`);
  }
  const res = fakeRes(200);
  let nextCalled = false;
  P.backupAfterChanges({ method: "PUT" }, res, () => { nextCalled = true; });
  assert.ok(nextCalled);
  res.finish();
  assert.equal(P.backupStatus().pending, "after settings change");
  await P.backupDb("flush");
});

test("a settings change is backed up within about a minute, not after the 15-minute gap", async () => {
  sqlite.prepare("INSERT INTO system_config (key, value, updated_at) VALUES ('t5', 'x', ?)").run(new Date().toISOString());
  await P.backupDb("upload so the gap starts now");
  P.scheduleBackup(0, "routine change");
  const routineDue = Date.parse(P.backupStatus().dueAt!);
  assert.ok(routineDue - Date.now() > 10 * 60_000, "routine changes wait for the long gap");
  P.scheduleBackup(15_000, "after settings change", { urgent: true });
  const urgentDue = Date.parse(P.backupStatus().dueAt!);
  assert.ok(urgentDue - Date.now() <= 61_000, `urgent change due in ${urgentDue - Date.now()} ms`);
  P.scheduleBackup(0, "another routine change");
  assert.equal(Date.parse(P.backupStatus().dueAt!), urgentDue, "a later routine request does not push it back");
  await P.backupDb("flush");
});
