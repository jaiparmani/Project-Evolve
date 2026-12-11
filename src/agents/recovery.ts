/**
 * Recovery agent: investigates a milestone the engineer keeps failing on.
 *
 * - diagnose: the same failure came back (or review keeps rejecting). Reads the
 *   attempt history and the actual source of the files involved, finds the
 *   root cause, and prescribes a different approach for the next attempt.
 * - reduce: the milestone is too big to land. Proposes the smallest part of it
 *   that is still genuinely useful (real code, real data, tested) plus the
 *   remaining work, which goes back to the backlog as the next milestone.
 *
 * One LLM request ("analyse" budget). Unusable output throws; the engine then
 * carries on without the recovery rather than failing the iteration for it.
 */
import { chatForTask } from "../llm/router.js";
import { config } from "../core/config.js";

export interface AttemptEvidence { attempt: number; code: string | null; rootCause: string | null; strategy: string | null; files?: string[] }

export interface RecoveryInput {
  mode: "diagnose" | "reduce";
  feature: { title: string; description: string };
  milestone: { title: string; description: string; acceptance: string[]; files: { create: string[]; modify: string[] } };
  attempts: AttemptEvidence[];
  /** path → current content (in the attempt's worktree), already trimmed. */
  sources: Record<string, string>;
  testScript: string;
}

export interface ReducedScope {
  title: string;
  description: string;
  acceptance: string[];
  files: { create: string[]; modify: string[] };
  remaining: { title: string; description: string; acceptance: string[] };
}

export interface RecoveryDecision {
  diagnosis: string;
  approach: string;
  /** Files the next attempt should work in, if the current plan's are wrong. */
  files?: { create: string[]; modify: string[] };
  reduce?: ReducedScope;
  /** A general rule that would have prevented this failure (kept only if the milestone then ships). */
  lesson?: string;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n… (truncated)` : s);

export function recoveryPrompt(input: RecoveryInput): string {
  const history = input.attempts.slice(-6).map((a) =>
    `Attempt ${a.attempt}: ${a.code ?? "?"}\n${clip(a.rootCause ?? "", 900)}${a.strategy ? `\nWas told: ${clip(a.strategy, 300)}` : ""}${a.files?.length ? `\nChanged: ${a.files.join(", ")}` : ""}`).join("\n\n");
  let budget = 24_000;
  const sources = Object.entries(input.sources).map(([p, c]) => {
    const body = clip(c, Math.max(500, Math.min(8000, budget)));
    budget -= body.length;
    return budget > 0 ? `--- ${p}\n${body}` : "";
  }).filter(Boolean).join("\n\n");
  const ask = input.mode === "reduce"
    ? `The milestone has failed repeatedly and is too big to land in one go. Propose the SMALLEST part of it that is still genuinely useful to a user and can be implemented and tested now: real code, real data or real behaviour, never a placeholder, mock data, documentation, styling or configuration alone. The rest becomes the next milestone.`
    : `The engineer keeps failing on this milestone. Find the ROOT CAUSE from the evidence and the actual code below (not from the agent's summaries), and prescribe a concrete approach for the next attempt that is genuinely different from what failed.`;
  return `You are the recovery engineer on an autonomous team. ${ask}

FEATURE: ${input.feature.title}
${clip(input.feature.description, 800)}

MILESTONE: ${input.milestone.title}
${clip(input.milestone.description, 1200)}
ACCEPTANCE:
${input.milestone.acceptance.map((a) => `- ${a}`).join("\n")}
PLANNED FILES: create ${JSON.stringify(input.milestone.files.create)}, modify ${JSON.stringify(input.milestone.files.modify)}
TEST SCRIPT: ${input.testScript}

FAILED ATTEMPTS (newest last):
${history || "none recorded"}

CURRENT CODE:
${sources || "(not available)"}

Return JSON:
{
  "diagnosis": "the actual root cause, citing file and line",
  "approach": "exact steps for the next attempt: what to change where, and what not to do again",
  "lesson": "one general rule for future work in this codebase that would have prevented this failure (not specific to this milestone), or \"\" if none",
  "files": { "create": [], "modify": [] }${input.mode === "reduce" ? `,
  "reduce": {
    "title": "the smaller milestone, outcome-focused",
    "description": "what the user can do after it and how it is built",
    "acceptance": ["2-4 observable, testable criteria"],
    "files": { "create": [], "modify": [] },
    "remaining": { "title": "...", "description": "the rest of the original milestone", "acceptance": ["..."] }
  }` : ""}
}`;
}

function strings(v: unknown): string[] { return Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim()).map((x) => (x as string).trim()) : []; }
function fileSet(v: unknown): { create: string[]; modify: string[] } {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  return { create: strings(o.create), modify: strings(o.modify) };
}

/** Validate the model's answer; anything unusable is an error, not a guess. */
export function parseRecovery(data: unknown, mode: RecoveryInput["mode"]): RecoveryDecision {
  const o = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const diagnosis = typeof o.diagnosis === "string" ? o.diagnosis.trim() : "";
  const approach = typeof o.approach === "string" ? o.approach.trim() : "";
  if (diagnosis.length < 10 || approach.length < 10) throw new Error("The recovery agent gave no usable diagnosis");
  const out: RecoveryDecision = { diagnosis: diagnosis.slice(0, 2000), approach: approach.slice(0, 2000) };
  const lesson = typeof o.lesson === "string" ? o.lesson.replace(/\s+/g, " ").trim() : "";
  if (lesson.length >= 20) out.lesson = lesson.slice(0, 400);
  const files = fileSet(o.files);
  if (files.create.length + files.modify.length) out.files = files;
  if (mode === "reduce") {
    const r = (o.reduce && typeof o.reduce === "object" ? o.reduce : null) as Record<string, unknown> | null;
    const rem = (r?.remaining && typeof r.remaining === "object" ? r.remaining : null) as Record<string, unknown> | null;
    const acceptance = strings(r?.acceptance);
    if (!r || typeof r.title !== "string" || !r.title.trim() || acceptance.length === 0) throw new Error("The recovery agent proposed no usable smaller milestone");
    out.reduce = {
      title: r.title.trim().slice(0, 200),
      description: String(r.description ?? r.title).slice(0, 2000),
      acceptance: acceptance.slice(0, 6),
      files: fileSet(r.files),
      remaining: {
        title: String(rem?.title ?? "Remaining work").slice(0, 200),
        description: String(rem?.description ?? "").slice(0, 2000),
        acceptance: strings(rem?.acceptance).slice(0, 6),
      },
    };
  }
  return out;
}

export async function recoverMilestone(input: RecoveryInput): Promise<RecoveryDecision> {
  const result = await chatForTask("analyse", [
    { role: "system", content: "You are a senior engineer who diagnoses failed changes from evidence. Reply with ONLY valid JSON." },
    { role: "user", content: recoveryPrompt(input) },
  ], { jsonMode: true, maxTokens: 6000, timeoutMs: config.evolution.agentTimeoutSeconds * 1000 });
  return parseRecovery(result.data, input.mode);
}
