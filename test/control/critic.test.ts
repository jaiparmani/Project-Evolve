import { test, before } from "node:test";
import assert from "node:assert/strict";
import { setupEnv } from "./helpers.ts";

setupEnv();
let classifyChecks: typeof import("../../src/agents/critic.ts").classifyChecks;
let applyEdits: typeof import("../../src/agents/builder.ts").applyEdits;
before(async () => {
  ({ classifyChecks } = await import("../../src/agents/critic.ts"));
  ({ applyEdits } = await import("../../src/agents/builder.ts"));
});

const pass = { passed: true, output: "" };
const fail = { passed: false, output: "error" };
const checks = (t: typeof pass, b: typeof pass, x: typeof pass) => ({ typescriptCheck: t, buildCheck: b, testCheck: x });

test("failing tests block a change", () => {
  const r = classifyChecks(checks(pass, pass, fail), checks(pass, pass, pass));
  assert.deepEqual(r.blocking, ["Tests failed"]);
});

test("a TypeScript or build failure blocks a change", () => {
  assert.equal(classifyChecks(checks(fail, pass, pass), null).blocking.length, 1);
  assert.equal(classifyChecks(checks(pass, fail, pass), null).blocking.length, 1);
});

test("without a baseline every failure blocks", () => {
  assert.equal(classifyChecks(checks(fail, fail, fail), null).blocking.length, 3);
});

test("a failure that already existed before the change doesn't block it", () => {
  const r = classifyChecks(checks(pass, pass, fail), checks(pass, pass, fail));
  assert.equal(r.blocking.length, 0);
  assert.equal(r.preExisting.length, 1);
});

test("all checks passing gives no blocking failures", () => {
  assert.equal(classifyChecks(checks(pass, pass, pass), null).blocking.length, 0);
});

test("applyEdits applies unique matches and skips missing or ambiguous ones", () => {
  const r = applyEdits("a\nb\nb\nc", [{ find: "a", replace: "A" }, { find: "b", replace: "B" }, { find: "zzz", replace: "" }]);
  assert.equal(r.content, "A\nb\nb\nc");
  assert.equal(r.applied, 1);
  assert.equal(r.skipped.length, 2);
});

test("applyEdits treats an insert that is already in the file as done (resent on a correction attempt)", () => {
  const once = applyEdits('import a from "a";\nrun();\n', [{ find: 'import a from "a";', replace: 'import a from "a";\nimport b from "b";' }]);
  const twice = applyEdits(once.content, [{ find: 'import a from "a";', replace: 'import a from "a";\nimport b from "b";' }]);
  assert.equal(twice.content, once.content);
  assert.equal(twice.applied, 1);
  assert.equal(twice.skipped.length, 0);
});
