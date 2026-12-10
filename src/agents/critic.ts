import { MIN_PARAMS_B, chatForTask } from "../llm/router.js";
import { config } from "../core/config.js";
import { rethrowIfLLMStop, tooSmall } from "../llm/budget.js";
import { childLogger } from "../core/logger.js";
import { childEnv } from "../core/child-env.js";
import { exec } from "child_process";
import { promisify } from "util";
import { existsSync, readFileSync } from "fs";
import { resolve } from "path";

const execAsync = promisify(exec);
const log = childLogger("critic");

export interface CheckResult {
  passed: boolean;
  output: string;
  /** False when the check does not apply (no tsconfig, no build/test script). */
  ran?: boolean;
}

export interface Checks {
  typescriptCheck: CheckResult;
  buildCheck: CheckResult;
  testCheck: CheckResult;
}

interface CodeReview {
  approved: boolean;
  /** Did the change actually deliver the improvement it was meant to? */
  goalMet: boolean;
  goalGaps: string[];
  feedback: string;
  qualityScore: number;
  findings: Array<{
    issue: string;
    severity: string;
    confidence: number;
    filePath?: string;
  }>;
}

export interface EvaluationResult extends Checks {
  codeReview: CodeReview;
  overallPassed: boolean;
  rejectionReason?: string;
  /** Deterministic gates that blocked the change. */
  blockingFailures: string[];
  /** Checks that failed before the change too; reported but not blocking. */
  preExistingFailures: string[];
  reviewSkipped: boolean;
}

/** Output kept from a check: enough for every failing test's diagnostic, not the whole log. */
const OUTPUT_LIMIT = 16_000;
const COMMAND_TIMEOUT_MS = Number(process.env.EVOLVE_CHECK_TIMEOUT_SECONDS || 300) * 1000;

/** Keep failures visible: when output is long, keep its failing parts plus the tail (the summary). */
export function keepRelevant(output: string, limit = OUTPUT_LIMIT): string {
  if (output.length <= limit) return output;
  const lines = output.split("\n");
  const keep = new Set<number>();
  lines.forEach((l, i) => {
    if (/^\s*not ok \d+|error TS\d+|Error:|SyntaxError|Cannot find module/.test(l)) for (let j = i; j < Math.min(lines.length, i + 25); j++) keep.add(j);
  });
  const failing = [...keep].sort((a, b) => a - b).map((i) => lines[i]).join("\n");
  const tail = output.slice(-Math.floor(limit / 3));
  return `${failing.slice(0, limit - tail.length - 40)}\n… (output trimmed) …\n${tail}`;
}

async function runCommand(cmd: string, cwd: string): Promise<CheckResult> {
  try {
    const { stdout, stderr } = await execAsync(cmd, { cwd, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, env: childEnv({ CI: "true" }) });
    return { passed: true, ran: true, output: keepRelevant([stdout, stderr].filter(Boolean).join("\n")) };
  } catch (e: unknown) {
    const err = e as { stdout?: string; stderr?: string; message?: string; killed?: boolean; signal?: string };
    const timedOut = err.killed || err.signal === "SIGTERM";
    const out = [err.stdout, err.stderr].filter(Boolean).join("\n") || err.message || "Command failed";
    return {
      passed: false,
      ran: true,
      output: keepRelevant(out) + (timedOut ? `\nError: \`${cmd}\` was stopped after ${COMMAND_TIMEOUT_MS / 1000}s (timeout). Tests must finish quickly: start one server per file, close it, and avoid waits.` : ""),
    };
  }
}

/** Type-check, build and test the app in workDir. No LLM involved. */
export async function runChecks(workDir: string): Promise<Checks> {
  const hasPackageJson = existsSync(resolve(workDir, "package.json"));
  const hasTsConfig = existsSync(resolve(workDir, "tsconfig.json"));
  let pkg: { scripts?: Record<string, string> } = {};
  if (hasPackageJson) {
    try { pkg = JSON.parse(readFileSync(resolve(workDir, "package.json"), "utf-8")); } catch {
      return {
        typescriptCheck: { passed: false, ran: true, output: "package.json is not valid JSON" },
        buildCheck: { passed: false, ran: true, output: "package.json is not valid JSON" },
        testCheck: { passed: false, ran: true, output: "package.json is not valid JSON" },
      };
    }
    // Dependencies for tsc/build/tests. --ignore-scripts: no install hooks from agent-written package.json.
    // --include=dev: the control plane runs with NODE_ENV=production, which would otherwise skip
    // typescript, @types/* and the test tooling, so every compile fails on untouched files.
    await runCommand("npm install --include=dev --ignore-scripts --no-audit --no-fund 2>&1 || true", workDir);
  }

  let typescriptCheck: CheckResult = { passed: true, ran: false, output: "No TypeScript config found" };
  if (hasTsConfig) {
    typescriptCheck = await runCommand("npx tsc --noEmit 2>&1 || true", workDir);
    typescriptCheck.passed = !typescriptCheck.output.includes("error TS");
  }

  let buildCheck: CheckResult = { passed: true, ran: false, output: "No build script" };
  if (pkg.scripts?.build) buildCheck = await runCommand("npm run build 2>&1", workDir);

  let testCheck: CheckResult = { passed: true, ran: false, output: "No test script defined" };
  if (pkg.scripts?.test && pkg.scripts.test !== "echo \"Error: no test specified\" && exit 1") {
    testCheck = await runCommand("npm test 2>&1", workDir);
  }

  return { typescriptCheck, buildCheck, testCheck };
}

const CHECK_LABELS: Array<[keyof Checks, string]> = [
  ["typescriptCheck", "TypeScript check"],
  ["buildCheck", "Build"],
  ["testCheck", "Tests"],
];

/**
 * Which failed checks block the change. A check that also failed on the
 * untouched code (baseline) is pre-existing: it's reported but doesn't block,
 * otherwise one old failure would reject every future change. Without a
 * baseline every failure blocks.
 */
export function classifyChecks(checks: Checks, baseline?: Checks | null): { blocking: string[]; preExisting: string[] } {
  const blocking: string[] = [];
  const preExisting: string[] = [];
  for (const [key, label] of CHECK_LABELS) {
    if (checks[key].passed) continue;
    if (baseline && baseline[key].ran !== false && !baseline[key].passed) preExisting.push(`${label} (already failing before this change)`);
    else blocking.push(`${label} failed`);
  }
  return { blocking, preExisting };
}

export async function evaluate(
  workDir: string,
  changes: { filesChanged: string[]; log: string; rejectedPaths?: string[] },
  idea: { title: string; description: string },
  plan?: { filesToCreate?: string[]; acceptanceCriteria?: string[] },
  baseline?: Checks | null
): Promise<EvaluationResult> {
  log.info({ workDir, files: changes.filesChanged.length }, "Starting evaluation");

  const checks = await runChecks(workDir);
  const { typescriptCheck: tsCheck, buildCheck, testCheck } = checks;
  const { blocking, preExisting } = classifyChecks(checks, baseline);
  if (changes.rejectedPaths?.length) blocking.push(`Tried to write outside the app directory: ${changes.rejectedPaths.join(", ")}`);

  // Deterministic goal check: files the plan said to create must exist.
  const planned = (plan?.filesToCreate || []).filter(Boolean);
  const missingFiles = planned.filter((f) => !changes.filesChanged.includes(f) && !existsSync(resolve(workDir, f)));
  const acceptance = (plan?.acceptanceCriteria || []).filter(Boolean);

  // Gates failed: reject without spending an LLM review. The failure output is
  // the feedback for a repair attempt.
  if (blocking.length) {
    const details = CHECK_LABELS
      .filter(([k]) => !checks[k].passed)
      .map(([k, label]) => `${label} output:\n${checks[k].output.slice(-800)}`)
      .join("\n\n");
    const rejectionReason = blocking.join("; ");
    log.info({ blocking, preExisting }, "Deterministic gates failed — review skipped");
    return {
      ...checks,
      codeReview: { approved: false, goalMet: false, goalGaps: blocking, feedback: `${rejectionReason}\n\n${details}`.slice(0, 3000), qualityScore: 0, findings: [] },
      overallPassed: false,
      rejectionReason,
      blockingFailures: blocking,
      preExistingFailures: preExisting,
      reviewSkipped: true,
    };
  }

  const changedContent: string[] = [];
  for (const f of changes.filesChanged.slice(0, 5)) {
    try {
      const content = readFileSync(resolve(workDir, f), "utf-8");
      changedContent.push(`--- ${f} ---\n${content.slice(0, 2000)}`);
    } catch {}
  }

  const prompt = `You are a code reviewer evaluating changes made by an AI developer.

IMPROVEMENT GOAL: ${idea.title}
Description: ${idea.description}

ACCEPTANCE CRITERIA:
${acceptance.map((a) => `- ${a}`).join("\n") || "- The improvement goal above is visibly implemented"}

FILES THE PLAN SAID TO CREATE: ${planned.join(", ") || "none"}
${missingFiles.length ? `NOT CREATED: ${missingFiles.join(", ")}` : ""}

ALL FILES CHANGED: ${changes.filesChanged.join(", ")}

CHANGES MADE:
${changes.log}

CHANGED CODE:
${changedContent.join("\n\n").slice(0, 4000)}

AUTOMATED CHECKS:
- TypeScript: ${tsCheck.passed ? "PASSED" : "FAILED"} — ${tsCheck.output.slice(0, 500)}
- Build: ${buildCheck.passed ? "PASSED" : "FAILED"} — ${buildCheck.output.slice(0, 500)}
- Tests: ${testCheck.passed ? "PASSED" : "FAILED"} — ${testCheck.output.slice(0, 500)}

Evaluate these changes. For each finding, include a confidence score (0.0-1.0).

Return JSON:
{
  "approved": true/false,
  "feedback": "Specific, evidence-based feedback",
  "qualityScore": 0-100,
  "findings": [
    {
      "issue": "Description of the issue",
      "severity": "low|medium|high|critical",
      "confidence": 0.0-1.0,
      "filePath": "path/to/file if applicable"
    }
  ],
  "rejectionReason": "Only if rejected — the single most important reason",
  "goalMet": true/false,
  "goalGaps": ["Each part of the goal or acceptance criteria that is NOT done yet"]
}

goalMet is separate from approval: approve code that is safe, but set goalMet to false
if the change does not substantially deliver the IMPROVEMENT GOAL (for example it only
tweaks styles when the goal asked for new pages or a restructure).

No automated check that passed before this change fails now (any FAILED check above was already failing). Approve unless you find a serious issue:
- Changes introduce a clear, specific bug (cite the exact code)
- Changes delete working functionality without replacement
- Changes introduce an obvious security vulnerability (cite the code)

DO NOT reject for:
- Cosmetic-only changes (they still count as progress)
- Minor style differences or subjective preferences
- Missing tests (adding tests is a separate improvement)
- TypeScript not being set up yet (that's a separate gate)

Set goalMet to false whenever any acceptance criterion is not met; list each one in goalGaps.`;

  let codeReview: CodeReview;
  let rejectionReason: string | undefined;

  try {
    const result = await chatForTask("review", [
      { role: "system", content: "You are a strict but fair code reviewer. Every claim must cite specific code. Reply with ONLY valid JSON." },
      { role: "user", content: prompt },
    ], { jsonMode: true, timeoutMs: config.evolution.agentTimeoutSeconds * 1000 });

    const reviewData = (result as { data: Record<string, unknown> }).data;
    codeReview = {
      approved: reviewData.approved === true,
      goalMet: reviewData.goalMet !== false,
      goalGaps: Array.isArray(reviewData.goalGaps) ? (reviewData.goalGaps as unknown[]).map(String).slice(0, 8) : [],
      feedback: String(reviewData.feedback || ""),
      qualityScore: typeof reviewData.qualityScore === "number" ? reviewData.qualityScore : 50,
      findings: Array.isArray(reviewData.findings) ? (reviewData.findings as CodeReview["findings"]) : [],
    };
    if (reviewData.rejectionReason && !codeReview.approved) {
      rejectionReason = String(reviewData.rejectionReason);
    }
  } catch (e) {
    rethrowIfLLMStop(e);
    // A review that could not be read is not an approval.
    log.warn({ error: (e as Error).message }, "Code review returned an unusable response — not approving");
    codeReview = {
      approved: false,
      goalMet: false,
      goalGaps: ["Not verified: the reviewer's response could not be read"],
      feedback: "The reviewer's response could not be read, so the change was not approved.",
      qualityScore: 0,
      findings: [],
    };
    rejectionReason = "Reviewer response unusable";
  }

  // More than half the planned new files missing means the goal wasn't delivered,
  // whatever the reviewer model thinks.
  if (planned.length && missingFiles.length > planned.length / 2) {
    codeReview.goalMet = false;
    codeReview.goalGaps = [`Planned files not created: ${missingFiles.join(", ")}`, ...codeReview.goalGaps];
  }

  const overallPassed = codeReview.approved;
  if (!overallPassed && !rejectionReason) rejectionReason = codeReview.feedback.slice(0, 200) || "Reviewer rejected the change";

  log.info(
    {
      passed: overallPassed,
      quality: codeReview.qualityScore,
      tsCheck: tsCheck.passed,
      buildCheck: buildCheck.passed,
      testCheck: testCheck.passed,
      preExisting,
      reviewApproved: codeReview.approved,
      goalMet: codeReview.goalMet,
      findings: codeReview.findings.length,
    },
    "Evaluation complete"
  );

  return {
    ...checks,
    codeReview,
    overallPassed,
    rejectionReason,
    blockingFailures: [],
    preExistingFailures: preExisting,
    reviewSkipped: false,
  };
}

/**
 * Reviewer for feature delivery: reads the ACTUAL git diff (not a summary)
 * and judges each acceptance criterion with evidence. Only called once the
 * deterministic gates passed, so it never spends a call on broken code.
 * Unreadable output is a rejection, never an approval.
 */
export async function reviewDelivery(input: {
  feature: { title: string; description: string };
  milestone: { title: string; description: string };
  acceptance: string[];
  patch: string;
  gates: string[];
}): Promise<ReviewVerdict> {
  const patch = input.patch.length > 16_000 ? input.patch.slice(0, 16_000) + "\n… (diff truncated)" : input.patch;
  const prompt = `You review an autonomous engineer's change before it is merged.

FEATURE: ${input.feature.title}
${input.feature.description.slice(0, 800)}

MILESTONE: ${input.milestone.title}
${input.milestone.description.slice(0, 800)}

ACCEPTANCE CRITERIA (judge each one against the diff):
${input.acceptance.map((a, i) => `${i + 1}. ${a}`).join("\n")}

AUTOMATED GATES (already passed):
${input.gates.map((g) => `- ${g}`).join("\n")}

GIT DIFF:
${patch}

Return JSON:
{
  "approved": true/false,
  "superficial": true/false,
  "feedback": "specific, cites file and code",
  "criteria": [ { "criterion": "<copied exactly>", "passed": true/false, "evidence": "file:line or code that proves it, or what is missing" } ]
}

Rules:
- A criterion passes only if the diff contains code that implements it (and ideally a test that checks it). Claims in comments do not count.
- superficial = true if the change only pretends to deliver (stubs, TODOs, hard-coded fake data, UI with no behaviour, tests that assert nothing meaningful).
- Reject (approved=false) for a clear bug, removed functionality, or a security hole; cite the code.
- Do not reject for style preferences.`;
  try {
    const r = await chatForTask("review", [
      { role: "system", content: "You are a strict, evidence-based code reviewer. Reply with ONLY valid JSON." },
      { role: "user", content: prompt },
    ], { jsonMode: true, timeoutMs: config.evolution.agentTimeoutSeconds * 1000 });
    const d = (r as { data: Record<string, unknown> }).data;
    const criteria = Array.isArray(d.criteria) ? (d.criteria as Array<Record<string, unknown>>).map((c) => ({
      criterion: String(c.criterion ?? ""), passed: c.passed === true, evidence: String(c.evidence ?? "").slice(0, 400),
    })) : [];
    return { approved: d.approved === true, superficial: d.superficial === true, feedback: String(d.feedback ?? "").slice(0, 2000), criteria, model: r.meta?.model };
  } catch (e) {
    rethrowIfLLMStop(e);
    return { approved: false, superficial: false, feedback: "The reviewer's response could not be read, so the change was not approved.", criteria: [] };
  }
}

export interface ReviewVerdict {
  approved: boolean;
  superficial: boolean;
  feedback: string;
  criteria: Array<{ criterion: string; passed: boolean; evidence: string }>;
  /** The model that actually answered (the gateway rotates across providers). */
  model?: string;
  /** Models whose reviews make up this verdict. */
  reviewers?: string[];
}

/**
 * Two independent reviews from different models must both approve. Free models
 * are individually unreliable, but they make different mistakes: two that agree
 * are far more trustworthy than one. The gateway rotates keys and providers per
 * request, so a second call usually lands on a different model; if it returns
 * the same model, or one too small to judge, one more review is asked for.
 *
 * Cost: a rejection costs one call (the first review decides it); an approval
 * costs two, at most three. Criteria pass only when every counted reviewer
 * passes them; the rejecting reviewer's feedback goes to the engineer.
 */
export async function reviewDeliveryConsensus(
  input: Parameters<typeof reviewDelivery>[0],
  review: typeof reviewDelivery = reviewDelivery,
  opts: { required?: number; maxCalls?: number } = {},
): Promise<ReviewVerdict> {
  const required = opts.required ?? 2;
  const maxCalls = opts.maxCalls ?? 3;
  const counted: ReviewVerdict[] = [];
  const seen = new Set<string>();
  for (let call = 0; call < maxCalls && counted.length < required; call++) {
    const v = await review(input);
    const key = (v.model ?? "").toLowerCase();
    const weak = !!v.model && tooSmall(v.model, MIN_PARAMS_B.review);
    // A rejection with evidence stands on its own (unless the reviewer is too small to judge).
    if (!v.approved && !weak) return { ...v, reviewers: [...counted.map((c) => c.model ?? "?"), v.model ?? "?"], feedback: counted.length ? `A second reviewer (${v.model ?? "unknown model"}) rejected what the first approved: ${v.feedback}`.slice(0, 2000) : v.feedback };
    if (weak || (key && seen.has(key))) continue; // doesn't count as an independent opinion
    if (key) seen.add(key);
    counted.push(v);
  }
  if (!counted.length) return { approved: false, superficial: false, feedback: "No reviewer large enough to judge the change answered; not approved.", criteria: [], reviewers: [] };
  const merged = mergeCriteria(counted);
  // With only one independent approval (the pool kept returning the same model), accept it:
  // a free pool sometimes has one model, and blocking delivery on that would stall every run.
  return {
    approved: counted.every((c) => c.approved),
    superficial: counted.some((c) => c.superficial),
    feedback: counted.map((c) => `[${c.model ?? "reviewer"}] ${c.feedback}`).join("\n").slice(0, 2000),
    criteria: merged,
    model: counted[0].model,
    reviewers: counted.map((c) => c.model ?? "?"),
  };
}

/** A criterion passes only if every reviewer that assessed it passed it. */
function mergeCriteria(verdicts: ReviewVerdict[]): ReviewVerdict["criteria"] {
  const byKey = new Map<string, ReviewVerdict["criteria"][number]>();
  for (const v of verdicts) {
    for (const c of v.criteria) {
      const k = c.criterion.trim().toLowerCase();
      const prev = byKey.get(k);
      if (!prev) byKey.set(k, { ...c });
      else if (prev.passed && !c.passed) byKey.set(k, { ...c });
    }
  }
  return [...byKey.values()];
}
