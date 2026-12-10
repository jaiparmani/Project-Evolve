import { chatForTask } from "../llm/router.js";
import { config } from "../core/config.js";
import { childLogger } from "../core/logger.js";
import { readdirSync, readFileSync, existsSync } from "fs";
import { resolve, extname } from "path";

const log = childLogger("architect");

export interface ImplementationPlan {
  title: string;
  approach: string;
  steps: Array<{ step: number; description: string; files: string[] }>;
  filesToCreate: string[];
  filesToModify: string[];
  filesToDelete: string[];
  acceptanceCriteria: string[];
  regressionRisks: string[];
  estimatedComplexity: "low" | "medium" | "high";
  // Backlog contract (Phase 2); the planner fills these in when the brief lacks them.
  userProblem?: string;
  expectedOutcome?: string;
  testPlan?: string[];
  definitionOfDone?: string;
  planSource?: string;
  planError?: string;
}

function getProjectStructure(dir: string, depth = 3, prefix = ""): string[] {
  const result: string[] = [];
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "dist")
        continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      result.push(rel);
      if (entry.isDirectory() && depth > 1) {
        result.push(...getProjectStructure(resolve(dir, entry.name), depth - 1, rel));
      }
    }
  } catch {}
  return result;
}

/**
 * An outline of each key file rather than its full text: the planner needs to
 * know what exists and where, not every line. Keeping the prompt small is what
 * lets free models answer before the timeout.
 */
function readRelevantFiles(dir: string, fileList: string[]): string {
  const parts: string[] = [];
  for (const f of fileList.slice(0, 12)) {
    try {
      const content = readFileSync(resolve(dir, f), "utf-8");
      if (content.length <= 2500) { parts.push(`--- ${f} (${content.length} chars) ---\n${content}`); continue; }
      const outline = content.split("\n")
        .filter((l) => /<(section|div|nav|header|main|footer|h[1-3])[^>]*\bid=|<h[1-3]|function\s+\w+|class\s+\w+|app\.(get|post|use)\(|export\s|^\s*\.[\w-]+\s*\{|<script|<link|<style/.test(l))
        .map((l) => l.trim().slice(0, 140))
        .slice(0, 80);
      parts.push(`--- ${f} (${content.length} chars; outline) ---\n${outline.join("\n")}`);
    } catch {}
  }
  return parts.join("\n\n");
}

const PATH_RE = /(?:^|[\s`'"(])((?:[\w.-]+\/)*[\w.-]+\.(?:html|css|js|mjs|ts|json|md|webmanifest|svg))(?=[\s`'"),.:;]|$)/g;

/**
 * When the planner model fails, turn the idea's own brief into a plan instead of
 * defaulting to "edit index.html": each spec line becomes a step, and file paths
 * mentioned in the brief become files to create or modify.
 */
export function planFromBrief(
  appDir: string,
  idea: { title: string; description: string },
  keyFiles: string[],
  reason: string
): ImplementationPlan & { planSource: string; planError?: string } {
  const text = idea.description || idea.title;
  const specLines = text.split("\n").map((l) => l.trim()).filter((l) => /^(\d+[.)]|[-*•])\s+/.test(l)).map((l) => l.replace(/^(\d+[.)]|[-*•])\s+/, ""));
  const doneIdx = text.indexOf("Done when:");
  const stepLines = specLines.filter((l) => doneIdx < 0 || text.indexOf(l) < doneIdx);
  const acceptance = doneIdx >= 0 ? specLines.filter((l) => text.indexOf(l) > doneIdx) : [];
  const paths = [...new Set([...text.matchAll(PATH_RE)].map((m) => m[1].replace(/^\.?\//, "").replace(/^evolving-app\//, "")))]
    .filter((p) => !p.startsWith("node_modules"));
  const toModify = paths.filter((p) => existsSync(resolve(appDir, p)));
  const toCreate = paths.filter((p) => !existsSync(resolve(appDir, p)));
  if (!toModify.length) toModify.push(...keyFiles.filter((f) => f === "index.html"));
  const steps = (stepLines.length ? stepLines : [text]).slice(0, 10).map((d, i) => ({
    step: i + 1,
    description: d,
    files: paths.filter((p) => d.includes(p)).length ? paths.filter((p) => d.includes(p)) : (i === 0 ? toModify.slice(0, 1) : []),
  }));
  return {
    title: idea.title,
    approach: text.split("\n")[0],
    steps,
    filesToCreate: toCreate,
    filesToModify: toModify,
    filesToDelete: [],
    acceptanceCriteria: acceptance.length ? acceptance : [`${idea.title} is implemented and visible in the app`],
    regressionRisks: ["Existing features in index.html must keep working"],
    estimatedComplexity: toCreate.length > 2 ? "high" : "medium",
    planSource: "brief",
    planError: reason,
  };
}

export async function plan(
  appDir: string,
  selectedIdea: { title: string; description: string; category: string },
  observations: { appSummary: string }
): Promise<ImplementationPlan> {
  log.info({ idea: selectedIdea.title }, "Planning implementation");

  const structure = getProjectStructure(appDir);
  const keyFiles = structure.filter(
    (f) =>
      f.endsWith("package.json") ||
      f.endsWith("tsconfig.json") ||
      f.endsWith(".tsx") ||
      f.endsWith(".ts") ||
      f.endsWith("index.html") ||
      f.endsWith(".css")
  );
  const fileContents = readRelevantFiles(appDir, keyFiles);

  const prompt = `You are a software architect. Create a detailed implementation plan.

APPLICATION SUMMARY: ${observations.appSummary}

PROJECT STRUCTURE:
${structure.join("\n")}

KEY FILES (small files in full, large ones as an outline):
${fileContents.slice(0, 16000)}

SELECTED IMPROVEMENT:
Title: ${selectedIdea.title}
Description: ${selectedIdea.description}
Category: ${selectedIdea.category}

Create a precise implementation plan. Return JSON:
{
  "title": "Plan title",
  "approach": "Technical approach description",
  "steps": [
    { "step": 1, "description": "What to do", "files": ["path/to/file"] }
  ],
  "filesToCreate": ["new/file.ts"],
  "filesToModify": ["existing/file.ts"],
  "filesToDelete": [],
  "acceptanceCriteria": ["3-5 observable checks that prove it works"],
  "testPlan": ["2-5 checks that can be run or verified"],
  "userProblem": "the problem a user has today that this solves",
  "expectedOutcome": "what a user can do once it ships",
  "definitionOfDone": "one sentence",
  "regressionRisks": ["Might break X"],
  "estimatedComplexity": "low|medium|high"
}

Be specific about file paths and changes. Think BIG: plan a substantial upgrade that a user would
immediately notice — new pages, multi-file features, real interactivity, or a full visual redesign.
Spread the work across as many files as it needs (new files are welcome); 3-8 steps is typical.
If the description names files, pages or folders, include every one of them in filesToCreate or filesToModify.
The app is served as static files: any new page or script must be linked from index.html (or the shared nav) so users can reach it.`;

  // No fallback: if the planner fails, the iteration stops (Phase 1/2 rule).
  const result = await chatForTask("plan", [
      { role: "system", content: "You are a senior software architect. Reply with ONLY valid JSON." },
      { role: "user", content: prompt },
    ], { jsonMode: true, maxTokens: 6144, timeoutMs: 150_000 });

  const data = (result as unknown as { data: ImplementationPlan }).data;
  if (!Array.isArray(data?.steps) || !data.steps.length) throw new Error("The planner returned no steps, so nothing was built");
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String).map((x) => x.trim()).filter(Boolean) : []);
  const plan: ImplementationPlan = {
    ...data,
    acceptanceCriteria: list(data.acceptanceCriteria),
    testPlan: list(data.testPlan),
    planSource: "llm",
  };
  log.info({ steps: plan.steps.length, complexity: plan.estimatedComplexity }, "Plan complete");
  return plan;
}

/**
 * The plan for an item whose brief is already complete (steps, acceptance
 * criteria, test plan): built without an LLM call.
 */
export function planFromContract(
  appDir: string,
  idea: { title: string; description: string },
  contract: { spec: string[]; acceptance: string[]; testPlan?: string[]; userProblem?: string; expectedOutcome?: string; definitionOfDone?: string },
): ImplementationPlan {
  const base = planFromBrief(appDir, idea, existsSync(resolve(appDir, "index.html")) ? ["index.html"] : [], "");
  const steps = contract.spec.slice(0, 10).map((d, i) => ({
    step: i + 1,
    description: d,
    files: base.filesToCreate.concat(base.filesToModify).filter((p) => d.includes(p)),
  }));
  if (steps.length && !steps.some((st) => st.files.length) && base.filesToModify.length) steps[0].files = base.filesToModify.slice(0, 1);
  if (contract.testPlan?.length) {
    steps.push({ step: steps.length + 1, description: `Make sure these checks hold (add tests where the app has a test setup): ${contract.testPlan.join("; ")}`, files: [] });
  }
  return {
    ...base,
    steps: steps.length ? steps : base.steps,
    acceptanceCriteria: contract.acceptance,
    testPlan: contract.testPlan,
    userProblem: contract.userProblem,
    expectedOutcome: contract.expectedOutcome,
    definitionOfDone: contract.definitionOfDone,
    planSource: "brief",
    planError: undefined,
  };
}

// ---------- Feature planning (src/delivery) ----------

export interface FeaturePlan {
  scores: Record<string, unknown> | null;
  /** The planner may say the feature is too small to stand alone. */
  tooSmall: boolean;
  milestones: Array<{
    title: string; description: string; layers: string[]; subtasks: string[];
    acceptance: string[]; testPlan: string[]; files: { create: string[]; modify: string[] };
  }>;
}

export const MAX_MILESTONES = 6;
const strList = (v: unknown, max = 12): string[] => Array.isArray(v) ? v.map((x) => String(x ?? "").trim()).filter(Boolean).slice(0, max) : [];

/**
 * One planner call per feature, ever: the milestones are persisted and reused
 * by every later iteration (no replanning). Each milestone is a vertical
 * slice that one iteration can implement and test.
 */
export async function planFeature(
  feature: { title: string; description: string; acceptance?: string[] },
  ctx: { files: Array<{ path: string; size: number }>; scripts: Record<string, string>; dependencies: string[]; testConvention: string; outline: string },
): Promise<FeaturePlan> {
  const prompt = `Plan the delivery of one product feature as 2-6 SMALL milestones. Each one changes at most ~150 lines of source across at most ~4 files, is independently shippable and testable, and has 2-4 acceptance criteria (free models time out on big changes). Split anything larger into more milestones.

FEATURE: ${feature.title}
${feature.description.slice(0, 1500)}
${feature.acceptance?.length ? `\nFEATURE ACCEPTANCE:\n${feature.acceptance.map((a) => `- ${a}`).join("\n")}` : ""}

PROJECT FILES:
${ctx.files.map((f) => `${f.path} (${f.size} B)`).slice(0, 120).join("\n")}

SCRIPTS: ${JSON.stringify(ctx.scripts)}
DEPENDENCIES: ${ctx.dependencies.join(", ") || "none"}
TESTS: ${ctx.testConvention}

CODE OUTLINE:
${ctx.outline}

Return JSON:
{
  "tooSmall": false,
  "scores": { "userImpact": 0-10, "productValue": 0-10, "technicalSignificance": 0-10, "completeness": 0-10, "dependencies": 0-10, "effortIterations": 1-8, "risk": 0-10, "roadmapRelevance": 0-10 },
  "milestones": [
    {
      "title": "short, outcome-focused",
      "description": "what the user can do after this milestone and how it is built (persistence, API, UI)",
      "layers": ["backend", "frontend", "integration", "testing"],
      "subtasks": ["concrete technical tasks"],
      "acceptance": ["observable, testable criteria (2-4)"],
      "testPlan": ["test cases to add in test/*.test.mjs"],
      "files": { "create": ["paths relative to the app root"], "modify": ["existing paths"] }
    }
  ]
}

Rules:
- Keep each milestone's files list to 4 or fewer. Prefer more, smaller milestones over fewer, bigger ones.
- Order milestones so each builds on the previous one; the first one delivers the core capability end to end (data + API + UI) in a minimal form.
- Every milestone includes tests. No milestone is only documentation, styling, configuration or planning.
- Use only the existing stack and dependencies. Paths must be inside the app.
- Set tooSmall=true only if the whole feature is a trivial tweak that does not deserve milestones.`;
  const r = await chatForTask("plan", [
    { role: "system", content: "You are a principal engineer planning feature delivery. Reply with ONLY valid JSON." },
    { role: "user", content: prompt },
  ], { jsonMode: true, maxTokens: 12000, timeoutMs: config.evolution.agentTimeoutSeconds * 1000 });
  const d = (r as { data: Record<string, unknown> }).data;
  const milestones = (Array.isArray(d.milestones) ? d.milestones as Array<Record<string, unknown>> : []).slice(0, MAX_MILESTONES).map((m) => {
    const files = (m.files && typeof m.files === "object" ? m.files : {}) as Record<string, unknown>;
    return {
      title: String(m.title ?? "").slice(0, 200),
      description: String(m.description ?? ""),
      layers: strList(m.layers, 6),
      subtasks: strList(m.subtasks),
      acceptance: strList(m.acceptance, 4),
      testPlan: strList(m.testPlan, 10),
      files: { create: strList(files.create, 15), modify: strList(files.modify, 15) },
    };
  }).filter((m) => m.title && m.acceptance.length && m.testPlan.length);
  if (!milestones.length && d.tooSmall !== true) throw new Error("The planner returned no usable milestones (each needs acceptance criteria and tests)");
  log.info({ feature: feature.title, milestones: milestones.length }, "Feature planned");
  return { scores: (d.scores && typeof d.scores === "object" ? d.scores : null) as Record<string, unknown> | null, tooSmall: d.tooSmall === true, milestones };
}
