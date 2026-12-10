/**
 * Delivery verification: objective checks on what actually changed, never on
 * what an agent says it did. Works on the git diff of the isolated worktree
 * against the commit it started from.
 *
 * Generated files, lockfiles, docs, formatting-only and style-only changes do
 * not count as implementation; test files only count when they add real test
 * cases and the test run shows more tests executing than before.
 */
import { execFileSync } from "child_process";
import type { Checks } from "../agents/critic.js";
import { correctable, rootCause, type ClassifiedFailure } from "./retry.js";
import { problemKeys, type RuntimeProbe } from "./runtime.js";

export type FileKind = "source" | "test" | "style" | "docs" | "config" | "lockfile" | "generated" | "other";

export interface FileChange { path: string; kind: FileKind; added: number; removed: number; meaningfulAdded: number; testCases: number }

export interface DiffAnalysis {
  files: FileChange[];
  /** Executable/markup lines added in source files (no blanks, comments, whitespace-only edits). */
  sourceLines: number;
  sourceFiles: string[];
  testFiles: string[];
  testCasesAdded: number;
  /** Names of the test cases added, e.g. "known tool routes return 200". */
  testNames?: string[];
  /** Only docs/config/style/lockfile/generated, or whitespace-only. */
  substantive: boolean;
  patch: string;
}

export interface CheckOutcome { id: string; name: string; passed: boolean; detail: string }

export interface Criterion { criterion: string; passed: boolean; evidence: string }

export interface VerificationReport {
  checks: CheckOutcome[];
  diff: Omit<DiffAnalysis, "patch">;
  testsBefore: number | null;
  testsAfter: number | null;
  testsPassed: number | null;
  regression: boolean;
  criteria: Criterion[];
  /** First failing check, as a correctable failure for the retry engine. */
  failure: ClassifiedFailure | null;
}

/** Below this many meaningful source lines a change is too small to be a milestone. */
export const MIN_SOURCE_LINES = Number(process.env.EVOLVE_MIN_SOURCE_LINES || 15);

export function classifyPath(p: string): FileKind {
  const f = p.toLowerCase();
  if (/(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|npm-shrinkwrap\.json)$/.test(f)) return "lockfile";
  if (/(^|\/)(dist|build|coverage|\.next|out|node_modules)\//.test(f) || /\.(min\.js|map)$/.test(f)) return "generated";
  if (/(^|\/)(test|tests|__tests__)\//.test(f) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(f)) return "test";
  if (/\.(md|mdx|txt|rst|adoc)$/.test(f) || /(^|\/)docs?\//.test(f) || /(^|\/)(license|changelog)/.test(f)) return "docs";
  if (/\.(css|scss|sass|less)$/.test(f)) return "style";
  if (/\.(json|ya?ml|toml|ini)$/.test(f) || /(^|\/)\.[a-z]+rc(\.[a-z]+)?$/.test(f) || /(^|\/)(tsconfig|eslint|prettier|jest|vite|webpack)[^/]*$/.test(f)) return "config";
  if (/\.([cm]?[jt]sx?|html?|vue|svelte)$/.test(f)) return "source";
  return "other";
}

const COMMENT = /^\s*(\/\/|\/\*|\*|\*\/|<!--|-->|#)/;
const TEST_CASE = /\b(test|it)\s*\(\s*['"`]/g;
const TEST_NAME = /\b(?:test|it)\s*\(\s*(['"`])((?:(?!\1).){1,200})\1/g;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
}

/** Stage everything in the worktree and analyse the change against `base`. */
export function analyseDiff(workDir: string, base: string): DiffAnalysis {
  git(workDir, ["add", "-A", "--", "."]);
  // -w: whitespace-only edits disappear, so formatting churn counts as nothing.
  const patch = git(workDir, ["diff", "--cached", "-w", "--ignore-blank-lines", "--relative", "--no-color", "--no-ext-diff", base, "--", "."]);
  const files = new Map<string, FileChange>();
  const testNames: string[] = [];
  let cur: FileChange | null = null;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const m = / b\/(.+)$/.exec(line);
      const path = m ? m[1] : line;
      cur = { path, kind: classifyPath(path), added: 0, removed: 0, meaningfulAdded: 0, testCases: 0 };
      files.set(path, cur);
      continue;
    }
    if (!cur || line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) {
      cur.added++;
      const body = line.slice(1);
      if (body.trim() && !COMMENT.test(body)) cur.meaningfulAdded++;
      if (cur.kind === "test") {
        cur.testCases += (body.match(TEST_CASE) || []).length;
        for (const m of body.matchAll(TEST_NAME)) if (!m[2].includes("${")) testNames.push(m[2]);
      }
    } else if (line.startsWith("-")) cur.removed++;
  }
  const list = [...files.values()].filter((f) => f.added + f.removed > 0);
  const source = list.filter((f) => f.kind === "source");
  const sourceLines = source.reduce((n, f) => n + f.meaningfulAdded, 0);
  const tests = list.filter((f) => f.kind === "test" && f.testCases > 0);
  return {
    files: list,
    sourceLines,
    sourceFiles: source.map((f) => f.path),
    testFiles: tests.map((f) => f.path),
    testCasesAdded: tests.reduce((n, f) => n + f.testCases, 0),
    testNames,
    substantive: sourceLines >= MIN_SOURCE_LINES,
    patch,
  };
}

/** Test counts from a node:test / TAP summary ("# tests 12", "# pass 12"); jest's "Tests: 3 passed, 3 total". */
export function testCounts(output: string): { total: number; passed: number; failed: number } | null {
  const tap = /# tests (\d+)[\s\S]*?# pass (\d+)[\s\S]*?# fail (\d+)/.exec(output);
  if (tap) return { total: +tap[1], passed: +tap[2], failed: +tap[3] };
  const jest = /Tests:\s+(?:(\d+) failed, )?(\d+) passed, (\d+) total/.exec(output);
  if (jest) return { total: +jest[3], passed: +jest[2], failed: +(jest[1] || 0) };
  return null;
}

/** Names of the tests that passed (TAP "ok 3 - name", spec "✔ name"); skipped tests are left out. */
export function passingTests(output: string): Set<string> {
  const out = new Set<string>();
  for (const l of output.split("\n")) {
    const t = l.trim().replace(/\s*\([\d.]+m?s\)$/, "");
    if (/#\s*(SKIP|TODO)\b/i.test(t)) continue;
    const m = /^ok \d+ - (.+)$/.exec(t) ?? /^[✔✓] (.+)$/.exec(t);
    if (m) out.add(m[1].trim());
  }
  return out;
}

/** Whether a test of this name shows up as a result line (TAP "ok 3 - name", spec "✔ name"). */
export function testRan(output: string, name: string): boolean {
  const n = name.trim();
  if (!n) return false;
  return output.split("\n").some((l) => {
    const t = l.trim().replace(/\s*\([\d.]+m?s\)$/, "");
    return t.endsWith(n) && (/^(not )?ok \d+ - /.test(t) || /^[✔✖✓✗]/.test(t));
  });
}

/** A file the browser loads: pages, and scripts outside the server's src/. */
function isClientFile(path: string): boolean {
  const f = path.toLowerCase();
  if (classifyPath(f) !== "source") return false;
  if (/\.html?$/.test(f)) return true;
  return /\.m?js$/.test(f) && !/^src\//.test(f) && !/(^|\/)server\.m?js$/.test(f);
}

const ABSOLUTE_URL = [
  /\bfetch\(\s*["'`]\/(?!\/)/,
  /\b(?:src|href|action)\s*=\s*["']\/(?!\/)/,
  /\b(?:location(?:\.href)?|window\.location)\s*=\s*["'`]\/(?!\/)/,
  /\bnew\s+(?:EventSource|WebSocket|Request)\(\s*["'`]\/(?!\/)/,
];

/** Added lines in client files that use a root-absolute URL ("/api/x"); "file: line" each. */
export function absoluteClientUrls(patch: string): string[] {
  const hits: string[] = [];
  let file = "";
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) { file = / b\/(.+)$/.exec(line)?.[1] ?? ""; continue; }
    if (!line.startsWith("+") || line.startsWith("+++") || !isClientFile(file)) continue;
    const body = line.slice(1);
    if (ABSOLUTE_URL.some((re) => re.test(body))) hits.push(`${file}: ${body.trim().slice(0, 160)}`);
  }
  return hits;
}

const planWords = (texts: string[]) => [...new Set(texts.join(" ").toLowerCase().match(/[a-z][a-z0-9-]{4,}/g) || [])]
  .filter((w) => !/^(should|would|could|their|there|which|about|users?|makes?|using|every|after|before|other|these|those|added?|create|update|works?|page|feature|support)$/.test(w));

/**
 * The deterministic part of verification (checks 1-5 and 7). Acceptance
 * criteria and review (6 and 8) are added by the engine after the reviewer;
 * commit and persistence (9, 10) after the commit.
 */
export function verifyChange(input: {
  diff: DiffAnalysis;
  checks: Checks;
  baseline: Checks | null;
  plannedFiles: string[];
  goalTexts: string[];
  /** The built app started and its pages requested (runtime evidence). */
  runtime?: RuntimeProbe | null;
  baselineRuntime?: RuntimeProbe | null;
}): VerificationReport {
  const { diff, checks, baseline } = input;
  const out: CheckOutcome[] = [];
  // Several checks can fail at once; report the one that explains the others
  // (a syntax error also fails the tests, so "compile" wins).
  const PRIORITY = ["compile", "build", "no_changes", "runtime", "tests", "regression", "absolute_urls", "not_substantive", "missing_tests", "irrelevant"];
  const found: ClassifiedFailure[] = [];
  const fail = (f: ClassifiedFailure) => { found.push(f); };

  // 1. Actual, substantive source changes.
  const kinds = [...new Set(diff.files.map((f) => f.kind))];
  const codeOk = diff.substantive;
  out.push({ id: "code_changes", name: "Source code changed", passed: codeOk,
    detail: codeOk ? `${diff.sourceLines} meaningful lines in ${diff.sourceFiles.length} source file(s)`
      : diff.files.length === 0 ? "No file changes" : `Only ${diff.sourceLines} meaningful source lines (need ${MIN_SOURCE_LINES}); changed kinds: ${kinds.join(", ") || "none"}` });
  if (!codeOk) fail(correctable(diff.files.length ? "not_substantive" : "no_changes", out[0].detail));

  // 2. Relevant to the selected feature: touches planned files or the feature's vocabulary.
  const planned = input.plannedFiles.filter(Boolean);
  const touchedPlanned = diff.sourceFiles.concat(diff.testFiles).filter((f) => planned.some((p) => f === p || f.endsWith("/" + p) || p.endsWith("/" + f)));
  const words = planWords(input.goalTexts);
  const added = diff.patch.split("\n").filter((l) => l.startsWith("+")).join("\n").toLowerCase();
  const wordHits = words.filter((w) => added.includes(w));
  const relevant = touchedPlanned.length > 0 || wordHits.length >= Math.min(2, words.length);
  out.push({ id: "relevant", name: "Changes are relevant to the feature", passed: relevant,
    detail: relevant ? `${touchedPlanned.length} planned file(s) changed; feature terms used: ${wordHits.slice(0, 6).join(", ") || "—"}` : `No planned file changed and feature terms absent (${words.slice(0, 6).join(", ")})` });
  if (!relevant) fail(correctable("irrelevant", out[1].detail));

  // 3. Tests added or meaningfully extended.
  const testsOk = diff.testCasesAdded > 0;
  out.push({ id: "tests_added", name: "Tests added or extended", passed: testsOk,
    detail: testsOk ? `${diff.testCasesAdded} new test case(s) in ${diff.testFiles.join(", ")}` : "No new test cases" });
  if (!testsOk) fail(correctable("missing_tests", "The change adds no test cases"));

  // 4. Tests run and pass, and the new tests are among those executed.
  const after = testCounts(checks.testCheck.output);
  const before = baseline ? testCounts(baseline.testCheck.output) : null;
  const ran = checks.testCheck.ran !== false;
  // A rewritten test file can keep the total flat while new tests do run, so a
  // new test seen by name in the output counts too.
  const names = diff.testNames ?? [];
  const seen = names.filter((n) => testRan(checks.testCheck.output, n));
  const grew = (after && before ? after.total > before.total : after ? after.total > 0 : ran) || seen.length > 0;
  const testsPass = ran && checks.testCheck.passed && !!grew;
  const notRun = names.length ? ` None of the added tests ran: ${names.slice(0, 5).map((n) => `"${n}"`).join(", ")}${names.length > 5 ? "…" : ""}. Put them in a file the test script runs (${(diff.testFiles ?? []).join(", ") || "no test file"} was changed).` : "";
  out.push({ id: "tests_pass", name: "Tests execute and pass", passed: testsPass,
    detail: !ran ? "The app has no test script" : !checks.testCheck.passed ? `Tests failed:\n${rootCause(checks.testCheck.output)}`
      : !grew ? `New tests did not run (${before?.total ?? "?"} → ${after?.total ?? "?"} tests).${notRun}` : `${after?.passed ?? "all"} passed${before ? ` (was ${before.total} tests, now ${after?.total})` : ""}${seen.length && after && before && after.total <= before.total ? `; new tests ran: ${seen.slice(0, 5).join(", ")}` : ""}` });
  if (!testsPass) fail(correctable(checks.testCheck.passed ? "missing_tests" : "tests", out[3].detail));

  // 5. Type check and build. Errors that already existed before the change
  // are reported but only NEW errors block (as with every other check).
  const newTsErrors = newErrorLines(checks.typescriptCheck.output, baseline?.typescriptCheck);
  const newBuildErrors = newErrorLines(checks.buildCheck.output, baseline?.buildCheck);
  const compileOk = checks.typescriptCheck.passed || (baseline !== null && !baseline.typescriptCheck.passed && newTsErrors.length === 0);
  const buildOk = checks.buildCheck.passed || (baseline !== null && !baseline.buildCheck.passed && newBuildErrors.length === 0);
  const preExisting = (!checks.typescriptCheck.passed && compileOk) || (!checks.buildCheck.passed && buildOk);
  out.push({ id: "build", name: "Type check and build succeed", passed: compileOk && buildOk,
    detail: !compileOk ? `Type errors:\n${newTsErrors.length ? newTsErrors.join("\n") : rootCause(checks.typescriptCheck.output)}`
      : !buildOk ? `Build failed:\n${newBuildErrors.length ? newBuildErrors.join("\n") : rootCause(checks.buildCheck.output)}`
      : preExisting ? "No new type or build errors (some errors already existed before this change)" : "tsc and build passed" });
  if (!compileOk) fail(correctable("compile", out[4].detail));
  else if (!buildOk) fail(correctable("build", out[4].detail));

  // 5b. Works under the /app mount: client code must not use absolute URLs, which would
  // reach the control room instead of the app's own server.
  const absolute = absoluteClientUrls(diff.patch);
  out.push({ id: "mount_safe", name: "Works under the /app mount", passed: absolute.length === 0,
    detail: absolute.length ? `Absolute URLs in client code (use relative ones, e.g. "api/x", "todos/app.js"):\n${absolute.slice(0, 8).join("\n")}${
      absolute.some((l) => /<base\s/i.test(l)) ? "\nRemove the <base> tag: the server inserts <base href> into every page it sends (from BASE_PATH); a hard-coded one breaks the app anywhere but /app/." : ""}` : "Client code uses relative URLs" });
  if (absolute.length) fail(correctable("absolute_urls", out[out.length - 1].detail));

  // 6b. Runtime evidence: the built app starts and serves its pages (as in production).
  // Only paths that work on the untouched code (or are new) can block.
  if (input.runtime && input.runtime.ran) {
    const rt = input.runtime;
    // A page that was missing before and now crashes, is served half-rendered, or
    // loads scripts that fail in the browser, is new breakage. Pre-existing problems don't block.
    const wasBroken = new Set(input.baselineRuntime?.started ? input.baselineRuntime.results.flatMap(problemKeys) : []);
    const broken = rt.started ? rt.results.map((r) => ({ r, keys: problemKeys(r).filter((k) => !wasBroken.has(k)) })).filter((x) => x.keys.length) : [];
    const ok = rt.started ? broken.length === 0 : !!(input.baselineRuntime && input.baselineRuntime.ran && !input.baselineRuntime.started);
    const serverLog = rootCause(rt.log, 30);
    const describe = ({ r, keys }: { r: RuntimeProbe["results"][number]; keys: string[] }) => {
      const head = `GET ${r.path} → ${r.finalPath ? `redirected to ${r.finalPath} → ` : ""}${r.status ?? r.error}${r.unfilled?.length ? ` but the page was served with unfilled template placeholders: ${r.unfilled.join(", ")} (fill them in on the server before sending the page)` : ""}`;
      const extra = keys.map((k) => k.slice(r.path.length + 1)).filter((k) => !["down", "error", "missing", "unfilled"].includes(k));
      return extra.length ? `${head}, but in a browser:\n${extra.map((e) => `  - ${e}`).join("\n")}` : head;
    };
    out.push({ id: "runtime", name: "Runs and works in a browser", passed: ok,
      detail: !rt.started ? `The app did not start: ${rt.reason}\n${serverLog}`
        : broken.length ? `Requests to the running app failed:\n${broken.map(describe).join("\n")}${rt.log.trim() ? `\nServer output:\n${serverLog}` : ""}`
        : `Started; ${rt.results.map((r) => `${r.path}${r.finalPath ? ` → ${r.finalPath}` : ""} ${r.status}${r.snapshot ? ` (${r.snapshot.assets.length} assets ok)` : ""}`).join(", ")}` });
    if (!ok) fail(correctable("runtime", out[out.length - 1].detail));
  }

  // 7. No regression: nothing that passed on the untouched code fails now.
  const regressed: string[] = [];
  if (baseline) {
    for (const [k, label] of [["typescriptCheck", "type check"], ["buildCheck", "build"], ["testCheck", "tests"]] as const) {
      if (baseline[k].passed && baseline[k].ran !== false && !checks[k].passed) regressed.push(label);
    }
    if (before && after && after.passed < before.passed) {
      // Name what stopped passing, so the engineer knows what to restore.
      const now = passingTests(checks.testCheck.output);
      const lost = [...passingTests(baseline.testCheck.output)].filter((n) => !now.has(n));
      regressed.push(`passing tests dropped ${before.passed} → ${after.passed}${lost.length
        ? `; no longer passing (failing, or deleted or renamed): ${lost.slice(0, 8).map((n) => JSON.stringify(n)).join(", ")}` : ""}`);
    }
  }
  out.push({ id: "no_regression", name: "No existing functionality broken", passed: regressed.length === 0,
    detail: regressed.length ? `Regressed: ${regressed.join(", ")}` : baseline ? "Everything that passed before still passes" : "No baseline (first run)" });
  if (regressed.length) fail(correctable("regression", out[out.length - 1].detail));

  const failure = found.sort((x, y) => PRIORITY.indexOf(x.code) - PRIORITY.indexOf(y.code))[0] ?? null;
  const { patch: _patch, ...diffOut } = diff;
  return {
    checks: out, diff: diffOut,
    testsBefore: before?.total ?? null, testsAfter: after?.total ?? null, testsPassed: after?.passed ?? null,
    regression: regressed.length > 0, criteria: [], failure,
  };
}

/** Compiler error lines in `output` that were not in the baseline output. */
function newErrorLines(output: string, baseline?: { output: string } | null): string[] {
  const errs = (o: string) => o.split("\n").map((l) => l.trim()).filter((l) => /error TS\d+|error:|Error:/.test(l));
  const before = new Set(baseline ? errs(baseline.output) : []);
  return errs(output).filter((l) => !before.has(l)).slice(0, 15);
}

/** Add the reviewer's verdict and acceptance criteria (checks 6 and 8). */
export function addReview(report: VerificationReport, review: { approved: boolean; superficial: boolean; feedback: string; criteria: Criterion[] }, expected: string[]): VerificationReport {
  const criteria = expected.map((c) => review.criteria.find((r) => r.criterion.trim().toLowerCase() === c.trim().toLowerCase())
    ?? review.criteria[expected.indexOf(c)]
    ?? { criterion: c, passed: false, evidence: "Not assessed by the reviewer" });
  const allPass = criteria.length > 0 && criteria.every((c) => c.passed);
  const reviewed = review.approved && !review.superficial;
  const checks = [
    ...report.checks,
    { id: "reviewed", name: "Diff reviewed and approved", passed: reviewed, detail: reviewed ? "Approved" : `${review.superficial ? "Superficial or misleading completion. " : ""}${review.feedback}`.slice(0, 1500) },
    { id: "acceptance", name: "Acceptance criteria satisfied", passed: allPass,
      detail: `${criteria.filter((c) => c.passed).length}/${criteria.length} passed${allPass ? "" : `; failing: ${criteria.filter((c) => !c.passed).map((c) => c.criterion).join("; ")}`}`.slice(0, 1500) },
  ];
  let failure = report.failure;
  if (!failure && !reviewed) failure = correctable("review_rejected", checks[checks.length - 2].detail);
  if (!failure && !allPass) failure = correctable("acceptance", checks[checks.length - 1].detail);
  return { ...report, checks, criteria, failure };
}

/** The deterministic gates (everything except review/acceptance) all passed. */
export function gatesPassed(r: VerificationReport): boolean {
  return r.checks.filter((c) => !["reviewed", "acceptance", "user_acceptance"].includes(c.id)).every((c) => c.passed);
}
