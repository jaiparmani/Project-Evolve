import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { resolveInside, PathViolationError } from "../../src/core/paths.ts";
import { childEnv } from "../../src/core/child-env.ts";

const root = mkdtempSync(join(tmpdir(), "evolve-paths-"));
const app = join(root, "app");
mkdirSync(join(app, "src"), { recursive: true });
symlinkSync(root, join(app, "escape"));

test("normal relative paths resolve inside the app", () => {
  assert.equal(resolveInside(app, "src/index.ts"), join(app, "src/index.ts"));
  assert.equal(resolveInside(app, "new/dir/file.ts"), join(app, "new/dir/file.ts"));
  assert.equal(resolveInside(app, "./src/../src/a.ts"), join(app, "src/a.ts"));
});

for (const bad of [
  "../package.json", "../../etc/passwd", "src/../../x", "/etc/passwd", "", "   ",
  ".git/config", "src/node_modules/x.js", ".env", "config/.env.production", "a\0b", "escape/package.json",
]) {
  test(`refuses ${JSON.stringify(bad)}`, () => {
    assert.throws(() => resolveInside(app, bad), PathViolationError);
  });
}

test("child processes don't inherit secrets", () => {
  const saved = { ...process.env };
  Object.assign(process.env, { GITHUB_TOKEN: "x", LLM_GATEWAY_TOKEN: "x", RENDER_DEPLOY_HOOK: "x", MY_API_KEY: "x", EVOLVE_ADMIN_TOKEN: "x", PATH_OK: "1" });
  try {
    const env = childEnv({ CI: "true" });
    for (const k of ["GITHUB_TOKEN", "LLM_GATEWAY_TOKEN", "RENDER_DEPLOY_HOOK", "MY_API_KEY", "EVOLVE_ADMIN_TOKEN"]) assert.equal(env[k], undefined, k);
    assert.equal(env.PATH_OK, "1");
    assert.equal(env.CI, "true");
    assert.ok(env.PATH);
  } finally {
    process.env = saved;
  }
});
