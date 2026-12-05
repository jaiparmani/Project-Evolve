/**
 * Strategist: refills an empty backlog. It is not part of a normal iteration
 * (selection is deterministic, from the backlog). It runs only when nothing in
 * the backlog is eligible for the current mode, and at most once a day (see
 * refillAllowed in core/idea-queue.ts).
 *
 * One call proposes a few candidates and picks one; the pick comes with the
 * full backlog contract (user problem, outcome, acceptance criteria, test
 * plan, steps) so it can be built without a separate planning call. Nothing is
 * invented when the model fails or proposes only duplicates: the iteration
 * ends with nothing built.
 */
import { chatForTask } from "../llm/router.js";
import { db, schema } from "../db/index.js";
import { childLogger } from "../core/logger.js";
import { nanoid } from "nanoid";
import { getOperatingMode, kindsFor, kindOf, normaliseKind, type Kind } from "../core/modes.js";
import { findDuplicate, contractFrom, type IdeaAnalysis } from "../core/idea-queue.js";

const log = childLogger("strategist");

interface Observation {
  category: string;
  description: string;
  severity: string;
  details: string;
  filePath?: string;
  confidence?: number;
  verified?: boolean;
}

export interface Idea {
  title: string;
  description: string;
  category: string;
  kind?: Kind;
  impact: number;
  confidence: number;
  effort: number;
  strategicValue: number;
  reason: string;
  addressesObservation?: string;
  /** Backlog contract; required for the selected idea. */
  userProblem?: string;
  expectedOutcome?: string;
  spec?: string[];
  acceptance?: string[];
  testPlan?: string[];
  definitionOfDone?: string;
}

interface DismissedFinding {
  observation: string;
  reason: string;
}

export interface StrategyResult {
  ideas: Idea[];
  selectedIdea: Idea | null;
  selectionReason: string;
  dismissedFindings: DismissedFinding[];
  flaggedForReview: boolean;
  noActionJustification?: string;
  /** The selected idea's backlog row, with its contract stored as analysis. */
  selectedIdeaId?: string;
}

const MODE_FOCUS: Record<string, string> = {
  feature: "Propose NEW user-facing features, or substantial enhancements of existing features that solve a stated user problem. No cosmetic-only changes.",
  enhancement: "Propose features, enhancements, or reliability/performance/accessibility/testing work with a clear user benefit.",
  optimisation: "Any kind is allowed, including refactoring and architecture, as long as the benefit is concrete.",
};

const num = (v: unknown, f: number) => { const n = Number(v); return Number.isFinite(n) ? Math.min(10, Math.max(1, n)) : f; };
const list = (v: unknown) => (Array.isArray(v) ? v.map(String).map((x) => x.trim()).filter(Boolean).slice(0, 10) : []);

function cleanIdea(raw: unknown): Idea | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const title = String(r.title || "").trim().slice(0, 200);
  if (!title) return null;
  const category = String(r.category || "feature");
  return {
    title,
    description: String(r.description || title).slice(0, 4000),
    category,
    kind: normaliseKind(r.kind) ?? kindOf({ category }),
    impact: num(r.impact, 6), confidence: num(r.confidence, 6), effort: num(r.effort, 5), strategicValue: num(r.strategicValue, 6),
    reason: String(r.reason || "").slice(0, 500),
    addressesObservation: r.addressesObservation ? String(r.addressesObservation) : undefined,
    userProblem: r.userProblem ? String(r.userProblem).slice(0, 600) : undefined,
    expectedOutcome: r.expectedOutcome ? String(r.expectedOutcome).slice(0, 600) : undefined,
    spec: list(r.spec),
    acceptance: list(r.acceptance),
    testPlan: list(r.testPlan),
    definitionOfDone: r.definitionOfDone ? String(r.definitionOfDone).slice(0, 600) : undefined,
  };
}

export async function strategize(
  projectId: string,
  cycleId: string,
  observations: {
    observations: Observation[];
    appSummary: string;
    qualityScore: number;
    qualityDimensions?: Record<string, unknown>;
  }
): Promise<StrategyResult> {
  const mode = getOperatingMode();
  const allowedKinds = kindsFor(mode);
  log.info({ projectId, cycleId, mode }, "Refilling the backlog");
  if (!allowedKinds.length) throw new Error("Operating mode is paused: nothing may be proposed");

  // Titles already shipped, rejected, blocked or waiting: never propose these again.
  const known = await db.select({ title: schema.ideas.title, status: schema.ideas.status }).from(schema.ideas);
  const avoid = known
    .filter((k) => ["shipped", "dismissed", "blocked", "failed", "queued", "building", "selected"].includes(String(k.status)))
    .map((k) => `${k.title} (${k.status})`)
    .slice(-60);

  const prompt = `You are the product strategist for a self-evolving web app (vanilla HTML/CSS/JS served by a small Node server).
The backlog is empty. Propose what to build next.

OPERATING MODE: ${mode.toUpperCase()}. Allowed kinds: ${allowedKinds.join(", ")}.
${MODE_FOCUS[mode] || ""}

APPLICATION SUMMARY: ${observations.appSummary}
QUALITY SCORE: ${observations.qualityScore}/100

FACTS FROM AUTOMATED CHECKS:
${observations.observations.slice(0, 15).map((o) => `- [${o.severity}] ${o.category}: ${o.description}${o.filePath ? ` (${o.filePath})` : ""}`).join("\n") || "- none"}

ALREADY DONE, REJECTED OR PLANNED (never propose these or near-duplicates):
${avoid.map((a) => `- ${a}`).join("\n") || "- nothing yet"}

RULES:
1. Propose up to 4 candidates, each of an allowed kind, each solving a concrete user problem.
2. Pick the single most valuable one. Priority = impact × confidence × strategic value.
3. The selected idea MUST include the full contract: userProblem, expectedOutcome, spec (3-8 concrete steps naming files), acceptance (3-5 observable checks), testPlan (2-5 checks that can be run or verified), definitionOfDone.
4. If nothing worthwhile and new is left, set selectedIdea to null and explain in noActionJustification.

Reply with ONLY JSON:
{
  "ideas": [{ "title": "...", "description": "...", "kind": "${allowedKinds.join("|")}", "category": "feature|ui|ux|performance|accessibility|testing|architecture|design",
              "impact": 1-10, "confidence": 1-10, "effort": 1-10, "strategicValue": 1-10, "reason": "..." }],
  "selectedIdea": { same fields, plus "userProblem", "expectedOutcome", "spec": [], "acceptance": [], "testPlan": [], "definitionOfDone" } or null,
  "selectionReason": "...",
  "noActionJustification": "only when selectedIdea is null"
}`;

  // No deterministic stand-in ideas: if this fails the iteration stops.
  const result = await chatForTask("strategize", [
    { role: "system", content: "You are a thoughtful product strategist. Reply with ONLY valid JSON." },
    { role: "user", content: prompt },
  ], { jsonMode: true, timeoutMs: 90_000, maxTokens: 4096 });
  const raw = ((result as { data: Record<string, unknown> }).data) || {};

  const ideas: Idea[] = [];
  const dropped: string[] = [];
  for (const c of [raw.selectedIdea, ...(Array.isArray(raw.ideas) ? raw.ideas : [])]) {
    const idea = cleanIdea(c);
    if (!idea) continue;
    if (ideas.some((i) => i.title.toLowerCase() === idea.title.toLowerCase())) {
      // The selected idea usually repeats in the list; keep the richer copy.
      continue;
    }
    if (!allowedKinds.includes(idea.kind!)) { dropped.push(`${idea.title} (kind ${idea.kind} not allowed in ${mode} mode)`); continue; }
    const dup = await findDuplicate(idea.title);
    if (dup) { dropped.push(`${idea.title} (duplicate of "${dup.title}", ${dup.status})`); continue; }
    ideas.push(idea);
  }
  if (dropped.length) log.info({ dropped }, "Dropped proposals");

  const selectedTitle = cleanIdea(raw.selectedIdea)?.title.toLowerCase();
  const selectedIdea = ideas.find((i) => i.title.toLowerCase() === selectedTitle) ?? null;

  const data: StrategyResult = {
    ideas,
    selectedIdea,
    selectionReason: String(raw.selectionReason || ""),
    dismissedFindings: [],
    flaggedForReview: false,
    noActionJustification: selectedIdea ? undefined
      : raw.noActionJustification ? String(raw.noActionJustification)
      : dropped.length ? `Every proposal was a duplicate or out of mode: ${dropped.join("; ")}` : "The strategist selected nothing",
  };

  const now = new Date().toISOString();
  for (const idea of ideas) {
    const id = nanoid();
    const isSelected = idea === selectedIdea;
    const analysis: IdeaAnalysis | null = isSelected
      ? {
          summary: idea.description,
          spec: idea.spec || [],
          acceptance: idea.acceptance || [],
          risks: [],
          verdict: "build",
          verdictReason: data.selectionReason.slice(0, 300) || "Selected by the strategist",
          ...contractFrom(idea),
        }
      : null;
    await db.insert(schema.ideas).values({
      id,
      projectId,
      cycleId,
      title: idea.title,
      description: idea.description,
      category: idea.category,
      kind: idea.kind,
      impact: idea.impact,
      confidence: idea.confidence,
      effort: idea.effort,
      strategicValue: idea.strategicValue,
      priorityScore: idea.impact * idea.confidence * idea.strategicValue,
      status: isSelected ? "building" : "proposed",
      source: "system",
      analysis: analysis ? JSON.stringify(analysis) : null,
      reason: idea.reason,
      createdAt: now,
      updatedAt: now,
    });
    if (isSelected) data.selectedIdeaId = id;
  }

  log.info({ selected: selectedIdea?.title || "none", ideas: ideas.length }, "Refill complete");
  return data;
}
