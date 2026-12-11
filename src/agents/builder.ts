import { chatForTask } from "../llm/router.js";
import { rethrowIfLLMStop } from "../llm/budget.js";
import { config } from "../core/config.js";
import { childLogger } from "../core/logger.js";
import { existsSync, mkdirSync, writeFileSync, readFileSync, unlinkSync } from "fs";
import { resolve, dirname } from "path";
import { resolveInside } from "../core/paths.js";
import { sqlite } from "../db/index.js";

const log = childLogger("builder");

interface FileChange {
  action: "create" | "modify" | "delete" | "patch";
  path: string;
  content?: string;
  /** For "patch": exact-text replacements, so a large file needn't be rewritten whole. */
  edits?: Array<{ find: string; replace: string }>;
}

/** Hard-won standing rules; more can be appended at runtime via system_config key `engineer_lessons`. */
export const BASE_LESSONS = [
  "Express 5 treats a route's trailing slash as optional: a route like /tools/:tool/ also matches /tools/app.js. Page routes must call next() for anything that isn't a page, so static files still load.",
  "Every client script/stylesheet goes under public/ and is referenced with a relative URL; a new page must be linked from the shared navigation in src/views/layout.html.",
  "Status codes in tests must match the route (e.g. a POST that creates returns 201): assert what the route actually returns and keep route and tests consistent.",
  "Element ids a script looks up (getElementById, querySelector(\"#x\")) must exist in that page's HTML.",
];
const MAX_EXTRA_LESSONS = 20;

/** Extra lessons from system_config `engineer_lessons` (JSON array of strings, at most 20 shown). */
export function extraLessons(): string[] {
  try {
    const raw = (sqlite.prepare("SELECT value FROM system_config WHERE key = 'engineer_lessons'").get() as { value: string } | undefined)?.value;
    const arr = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(arr)) return [];
    return arr.filter((x): x is string => typeof x === "string").map((x) => x.trim().replace(/\s+/g, " ").slice(0, 400)).filter(Boolean).slice(0, MAX_EXTRA_LESSONS);
  } catch { return []; }
}

export function lessonRules(): string {
  return [...BASE_LESSONS, ...extraLessons()].map((l) => `- ${l}`).join("\n");
}

/** Files above this size should be patched, not rewritten: free models truncate long outputs. */
const PATCH_THRESHOLD = 12_000;

/**
 * Apply find/replace edits. Each `find` must appear exactly once (after
 * normalising line endings) so an edit can't land in the wrong place.
 */
export function applyEdits(original: string, edits: Array<{ find: string; replace: string }>): { content: string; applied: number; skipped: string[] } {
  let content = original.replace(/\r\n/g, "\n");
  let applied = 0;
  const skipped: string[] = [];
  for (const e of edits) {
    if (!e || typeof e.find !== "string" || typeof e.replace !== "string" || !e.find) { skipped.push("(invalid edit)"); continue; }
    const find = e.find.replace(/\r\n/g, "\n");
    const replace = e.replace.replace(/\r\n/g, "\n");
    // A correction attempt often resends the whole change set on top of the
    // previous attempt's work: an edit whose result is already there is done.
    if (replace !== find && replace.length > 0 && content.includes(replace)) { applied++; continue; }
    const first = content.indexOf(find);
    if (first < 0) { skipped.push(`not found: ${find.slice(0, 60)}`); continue; }
    if (content.indexOf(find, first + 1) >= 0) { skipped.push(`ambiguous: ${find.slice(0, 60)}`); continue; }
    content = content.slice(0, first) + replace + content.slice(first + find.length);
    applied++;
  }
  return { content, applied, skipped };
}

interface BuildResult {
  filesChanged: string[];
  linesAdded: number;
  linesRemoved: number;
  log: string;
  /** Changes refused because their path was outside the app directory. */
  rejectedPaths: string[];
}

export async function build(
  workDir: string,
  implementationPlan: {
    title: string;
    approach: string;
    steps: Array<{ step: number; description: string; files: string[] }>;
    filesToCreate: string[];
    filesToModify: string[];
    filesToDelete: string[];
    /** Feature delivery: the milestone's acceptance criteria and required tests. */
    acceptanceCriteria?: string[];
    testPlan?: string[];
    testConvention?: string;
    requireTests?: boolean;
  },
  previousAttempt?: {
    rejectionReason: string;
    feedback: string;
    attempt: number;
    /** What to do differently (from the failure class). */
    strategy?: string;
    /** Earlier failed attempts on this milestone, so the same approach isn't repeated. */
    history?: string[];
  }
): Promise<BuildResult> {
  log.info({ workDir, title: implementationPlan.title, retry: previousAttempt?.attempt }, "Starting build");

  const existingFiles: Record<string, string> = {};
  const toModify = Array.isArray(implementationPlan.filesToModify) ? implementationPlan.filesToModify : [];
  const toCreate = Array.isArray(implementationPlan.filesToCreate) ? implementationPlan.filesToCreate : [];
  for (const f of [...toModify, ...toCreate]) {
    const fullPath = resolve(workDir, f);
    if (existsSync(fullPath)) {
      try {
        existingFiles[f] = readFileSync(fullPath, "utf-8");
      } catch {}
    }
  }

  // Give the model the FULL contents of every file it must rewrite (bounded so the
  // prompt stays within free-model context windows). Truncated context is what made
  // whole-file rewrites lossy.
  const CONTEXT_BUDGET = 90_000;
  let used = 0;
  const existingContext = Object.entries(existingFiles)
    .map(([path, content]) => {
      const room = Math.max(0, CONTEXT_BUDGET - used);
      const body = content.length <= room ? content : content.slice(0, room) + "\n/* …truncated… */";
      used += body.length;
      return `--- ${path} (${content.length} chars) ---\n${body}`;
    })
    .join("\n\n");

  const retryContext = previousAttempt
    ? `\n\nPREVIOUS ATTEMPT #${previousAttempt.attempt} WAS REJECTED:
Rejection reason: ${previousAttempt.rejectionReason}
Reviewer feedback: ${previousAttempt.feedback}

${previousAttempt.strategy ? `Corrective strategy: ${previousAttempt.strategy}\n` : ""}${previousAttempt.history?.length ? `Earlier failed attempts on this milestone (do NOT repeat these approaches):\n${previousAttempt.history.map((h) => `- ${h}`).join("\n")}\n` : ""}
You MUST fix the issues described above. Do not repeat the same mistakes. Address each point from the reviewer feedback specifically.\n`
    : "";
  const acceptance = implementationPlan.acceptanceCriteria?.filter(Boolean) ?? [];
  const testPlan = implementationPlan.testPlan?.filter(Boolean) ?? [];
  const deliveryContext = implementationPlan.requireTests
    ? `\nACCEPTANCE CRITERIA (all must be met by working code):\n${acceptance.map((a) => `- ${a}`).join("\n")}\n\nTESTS TO ADD (required):\n${testPlan.map((t) => `- ${t}`).join("\n")}\n${implementationPlan.testConvention ? `Test convention: ${implementationPlan.testConvention}\n` : ""}`
    : "";

  const prompt = `You are a senior developer implementing changes to an application.
${retryContext}
IMPLEMENTATION PLAN:
Title: ${implementationPlan.title}
Approach: ${implementationPlan.approach}

Steps:
${implementationPlan.steps.map((s) => `${s.step}. ${s.description} (files: ${s.files.join(", ")})`).join("\n")}

Files to create: ${toCreate.join(", ") || "none"}
Files to modify: ${toModify.join(", ") || "none"}
Files to delete: ${(Array.isArray(implementationPlan.filesToDelete) ? implementationPlan.filesToDelete : []).join(", ") || "none"}
${deliveryContext}
EXISTING FILE CONTENTS:
${existingContext || "No existing files"}

Generate the file changes. Return JSON:
{
  "changes": [
    {
      "action": "create|modify|delete|patch",
      "path": "relative/path/to/file",
      "content": "full file content (for create/modify)",
      "edits": [ { "find": "exact existing text, copied verbatim and unique in the file", "replace": "new text" } ]
    }
  ],
  "summary": "What was done"
}

For any existing file larger than ${Math.round(PATCH_THRESHOLD / 1000)} KB (${Object.entries(existingFiles).filter(([, c]) => c.length > PATCH_THRESHOLD).map(([p, c]) => `${p}: ${Math.round(c.length / 1000)} KB`).join(", ") || "none here"}),
use "patch" instead of rewriting it: each "find" must be copied exactly from the file and occur once.
To move a section out of a big file into its own page, create the new page with "create" and use
"patch" to replace that section in the big file with a link or loader.

CRITICAL RULES:
- Write COMPLETE file contents, not partial snippets or diffs.
- Match the EXISTING tech stack. If the app uses plain JavaScript and HTML, write JavaScript and HTML — do NOT introduce TypeScript, React, or other frameworks unless the plan explicitly says to.
- If creating a new file, include ALL necessary imports/requires.
- If modifying an existing small file with "modify", include the ENTIRE updated file content. For large files use "patch".
- Be AMBITIOUS. Ship a substantial, clearly visible upgrade — a whole new feature, page, or redesign — not a tweak.
- You may create several new files (pages, scripts, styles, API routes) and wire them together.
- Preserve existing features unless the plan says to replace them.
- Make sure the server can still start after your changes.
- Express 5 and @types/express 5 (TypeScript, strict): req.params.x and req.query.x are typed string | string[] (or ParsedQs), so convert before use: const name = String(req.params.name). Path patterns use Express 5 syntax ("/*splat", not "*"). Import types with "import type { Request, Response } from 'express'".
- The server runs COMPILED from dist/ (tsc compiles src/**/*.ts only and copies no other files). Never put HTML/templates/JSON the server reads at runtime under src/: put them in public/ or a top-level views/ folder and read them with resolve(__dirname, "../views/...") (from dist/server.js, ".." is the app root). If the plan puts such files under src/ anyway, read them from resolve(__dirname, "../src/...") - never from __dirname itself. A missing file there means every such page returns 500.
- The relative-URL rule is for pages and browser code only. Tests talk to the server directly: fetch(baseUrl + "/tools/x") with a slash between the origin and the path.
- Test files must match the app's test script pattern (e.g. test/<name>.test.mjs) and use node:test (import { test } from "node:test"; import assert from "node:assert/strict").
- .mjs/.js files (tests, browser scripts in public/) are plain JavaScript: no TypeScript syntax (no "as X", no type annotations, no interfaces). Only .ts files under src/ are compiled.
- Test files run IN PARALLEL. Start the server in tests with the app's existing test helper if it has one (e.g. test/helpers/server.mjs: const { base, stop } = await startServer(), which listens on a random port), or app.listen(0); never a fixed port, and always stop it. Keep src/server.ts exporting the app and only listening when run directly, as it does now: the tests depend on that.
- Import only Node built-ins and packages already listed in package.json; nothing else is installed (no jsdom, supertest, cheerio, node-fetch). Test pages by starting the server and checking fetch() responses: status codes and the HTML text with regexes.
${implementationPlan.requireTests
    ? "- You MUST add test files with real test cases for the new behaviour; they must pass under the app's test script. Never weaken or delete existing assertions."
    : "- Do NOT create test files unless the plan specifically asks for tests."}
- Every file under "Files to create" MUST appear in "changes" with full content. Skipping one means the goal is not met.
- The owner's Health data is available to pages read-only (never store or copy it): fetch("../integrations/health/summary") returns {"configured":true,"today":{"date":"YYYY-MM-DD","steps":n|null,"exerciseMinutes":n|null,"sleepHours":n|null,"activeEnergy":n|null,"restingHeartRate":n|null},"last7":[same shape],"links":[]} or {"configured":false} (show a friendly "connect Apple Health" note then). Pages must handle both and a failed request. Tests use made-up values; it is served by the host, not by this app's server.
- In production the app's own server runs behind the path prefix /app/. The server inserts the <base href> tag into every page it sends (from BASE_PATH): never write a <base> tag yourself, in templates, layouts or pages. So in HTML and client-side JavaScript use RELATIVE URLs with no leading slash: fetch("api/kanban"), <script src="todos/app.js">, <a href="todos/">. Never "/api/...", "/todos" or other absolute paths: they would reach a different server. Serve new HTML pages through the server's existing page helpers (e.g. sendPage(), or the layout renderer; they add the <base>), and link every new page from index.html (or the shared navigation) so users can reach it.
${lessonRules()}`;

  let changes: FileChange[] = [];
  try {
    const result = await chatForTask("implement", [
      { role: "system", content: "You are an expert developer. Reply with ONLY valid JSON containing file changes." },
      { role: "user", content: prompt },
    ], { jsonMode: true, maxTokens: 32000, timeoutMs: config.evolution.buildTimeoutSeconds * 1000 });

    const data = (result as unknown as { data: { changes: FileChange[]; summary: string } }).data;
    changes = (data.changes || []).filter((c: FileChange) => c.path && (c.action === "delete" || c.content || (c.action === "patch" && Array.isArray(c.edits) && c.edits.length)));
    log.info({ changes: changes.length }, "LLM produced changes");
  } catch (err) {
    rethrowIfLLMStop(err);
    // The model answered but not with usable changes. No canned fallback:
    // an attempt with no real change is a failed attempt.
    log.warn({ error: (err as Error).message }, "Builder got no usable changes from the model");
    return { filesChanged: [], linesAdded: 0, linesRemoved: 0, log: `No usable changes: ${(err as Error).message}`, rejectedPaths: [] };
  }

  if (changes.length === 0) {
    return { filesChanged: [], linesAdded: 0, linesRemoved: 0, log: "The model returned no file changes", rejectedPaths: [] };
  }
  log.info({ changes: changes.length }, "Applying changes");
  let linesAdded = 0;
  let linesRemoved = 0;
  const filesChanged: string[] = [];
  const buildLog: string[] = [];
  const rejectedPaths: string[] = [];

  for (const change of changes) {
    // Confinement: never write outside the app directory (the engine once
    // overwrote the control plane's own package.json this way).
    let fullPath: string;
    try {
      fullPath = resolveInside(workDir, change.path);
    } catch (e) {
      rejectedPaths.push(String(change.path));
      buildLog.push(`Refused ${change.action} ${change.path}: ${(e as Error).message}`);
      log.warn({ path: change.path, error: (e as Error).message }, "Refused out-of-bounds file change");
      continue;
    }

    if (change.action === "delete") {
      if (existsSync(fullPath)) {
        const old = readFileSync(fullPath, "utf-8");
        linesRemoved += old.split("\n").length;
        unlinkSync(fullPath);
        filesChanged.push(change.path);
        buildLog.push(`Deleted: ${change.path}`);
      }
      continue;
    }

    if (change.action === "patch") {
      if (!existsSync(fullPath)) { buildLog.push(`Skipped patch ${change.path}: file does not exist`); continue; }
      const old = readFileSync(fullPath, "utf-8");
      const { content, applied, skipped } = applyEdits(old, change.edits || []);
      if (skipped.length) log.warn({ file: change.path, skipped }, "Some edits did not apply");
      if (!applied) { buildLog.push(`Skipped patch ${change.path}: no edit matched (${skipped.slice(0, 3).join("; ")})`); continue; }
      writeFileSync(fullPath, content, "utf-8");
      linesRemoved += old.split("\n").length;
      linesAdded += content.split("\n").length;
      filesChanged.push(change.path);
      buildLog.push(`Patched: ${change.path} (${applied} edit${applied === 1 ? "" : "s"}${skipped.length ? `, ${skipped.length} skipped` : ""})`);
      continue;
    }

    if (!change.content) continue;

    const dir = dirname(fullPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

    if (existsSync(fullPath)) {
      const old = readFileSync(fullPath, "utf-8");
      // A rewrite that keeps <25% of a large file is almost always a truncated LLM response.
      if (old.length > 4000 && change.content.length < old.length * 0.25) {
        buildLog.push(`Skipped ${change.path}: new content looks truncated (${change.content.length} vs ${old.length} chars)`);
        log.warn({ file: change.path, before: old.length, after: change.content.length }, "Skipping likely-truncated rewrite");
        continue;
      }
      linesRemoved += old.split("\n").length;
    }

    writeFileSync(fullPath, change.content, "utf-8");
    linesAdded += change.content.split("\n").length;
    filesChanged.push(change.path);
    buildLog.push(`${change.action === "create" ? "Created" : "Modified"}: ${change.path}`);
  }

  log.info({ files: filesChanged.length, added: linesAdded, removed: linesRemoved }, "Build complete");

  return {
    filesChanged,
    linesAdded,
    linesRemoved,
    log: buildLog.join("\n"),
    rejectedPaths,
  };
}
