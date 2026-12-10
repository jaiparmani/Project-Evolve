import { test, before } from "node:test";
import assert from "node:assert/strict";
import { setupEnv } from "./helpers.ts";

setupEnv();
let loadCases: typeof import("../../src/evals/runner.ts").loadCases;
let cases: ReturnType<typeof loadCases>;
before(async () => {
  ({ loadCases } = await import("../../src/evals/runner.ts"));
  cases = loadCases();
});

test("ids are unique and every case is well-formed", () => {
  assert.equal(new Set(cases.map((c) => c.id)).size, cases.length);
  for (const c of cases) {
    for (const k of ["agent", "kind", "title", "source", "input", "expect"] as const) assert.ok(c[k], `${c.id}: missing ${k}`);
    assert.ok(c.kind === "good" || c.kind === "bug", `${c.id}: bad kind`);
  }
});

test("every mustMention regex compiles", () => {
  for (const c of cases) {
    const groups = (c.expect as { mustMention?: string[][] }).mustMention ?? [];
    for (const g of groups) {
      assert.ok(g.length > 0, `${c.id}: empty group`);
      for (const a of g) assert.doesNotThrow(() => new RegExp(a, "i"), `${c.id}: bad regex ${a}`);
    }
  }
});

test("review patches are non-empty and within the size cap; planted differ from good", () => {
  const review = cases.filter((c) => c.agent === "review");
  for (const c of review) {
    assert.ok(c.input.patch.length > 0 && c.input.patch.length <= 16000, `${c.id}: patch ${c.input.patch.length} chars`);
    assert.equal(c.expect.approved, c.kind === "good", `${c.id}: approved should match kind`);
  }
  const good = review.filter((c) => c.kind === "good").map((c) => c.input.patch);
  for (const c of review.filter((x) => x.source.startsWith("planted:"))) assert.ok(!good.includes(c.input.patch), `${c.id}: identical to a good patch`);
});

test("enough cases per agent, and bug cases say what to mention", () => {
  const n = (a: string) => cases.filter((c) => c.agent === a).length;
  assert.ok(n("review") >= 12 && n("qa") >= 4 && n("recovery") >= 3 && n("plan") >= 3, JSON.stringify({ review: n("review"), qa: n("qa"), recovery: n("recovery"), plan: n("plan") }));
  for (const c of cases.filter((x) => x.kind === "bug" && x.agent !== "plan")) {
    const m = (c.expect as { mustMention?: string[][] }).mustMention;
    assert.ok(m && m.length > 0, `${c.id}: bug case without mustMention`);
  }
  for (const c of cases.filter((x) => x.agent === "qa")) assert.equal((c.expect as { works: boolean }).works, c.kind === "good", `${c.id}: works should match kind`);
});
