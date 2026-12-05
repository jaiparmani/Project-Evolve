/**
 * Feature sizing and value. Deterministic: no LLM call.
 *
 * A feature is a coherent user-visible or system-level capability. Items that
 * are too small to stand alone (lint config, a README, one ARIA attribute, a
 * CSS tweak) are classed "trivial": they are never selected as a feature, only
 * done as subtasks of one.
 */

export interface FeatureScores {
  /** 0-10 each. */
  userImpact: number;
  productValue: number;
  technicalSignificance: number;
  /** How much of a complete capability it delivers (vs a fragment). */
  completeness: number;
  /** 0-10: how much it is blocked by other work (10 = heavily). */
  dependencies: number;
  /** Rough size in iterations (1 iteration ≈ one hour of agent work). */
  effortIterations: number;
  /** 0-10: chance it breaks working behaviour. */
  risk: number;
  /** 0-10: fit with the roadmap / operating mode. */
  roadmapRelevance: number;
}

export type FeatureSize = "trivial" | "small" | "substantial" | "large";

/** Tooling and chores: never a feature on their own, whatever else the title says. */
const ALWAYS_TRIVIAL: RegExp[] = [
  /\b(es)?lint(ing|er)?\b/i,
  /\bprettier\b/i,
  /\bpre-?commit\b/i,
  /\bhusky\b/i,
  /\breadme\b/i,
  /\btype declarations?\b/i,
  /\b(fix|resolve)\b.*\b(compil\w*|type|typescript|lint)\b.*\b(errors?|warnings?)\b/i,
  /\b(jest|testing framework|test harness)\b/i,
];

const TRIVIAL_PATTERNS: RegExp[] = [
  /\baccessib\w*\b/i,
  /\b(es)?lint(ing|er)?\b/i,
  /\bprettier\b/i,
  /\bpre-?commit\b/i,
  /\bhusky\b/i,
  /\breadme\b/i,
  /\bdocument(ation|s)?\b(?!.*\b(editor|upload|manager)\b)/i,
  /\bchangelog\b/i,
  /\bcode ?style\b/i,
  /\bformat(ting)?\b(?!.*\b(currency|date|export)\b)/i,
  /\btype declarations?\b/i,
  /\b(typo|spelling)\b/i,
  /\bpolish\b/i,
  /\baria\b/i,
  /\bsecurity headers?\b/i,
  /\bfavicon\b/i,
  /\bmeta tags?\b/i,
  /\b(colou?r|font|spacing|padding|margin)s?\b(?!.*\b(picker|theme editor)\b)/i,
  /\bconfigur(e|ation)\b.*\b(script|tool|pipeline)\b/i,
];

/** Words that signal a real capability: persistence, APIs, UI flows, integrations. */
const CAPABILITY_PATTERNS: RegExp[] = [
  /\b(tracker|planner|board|kanban|calendar|dashboard|inbox|notification|search|filter|analytics|report|chart|import|export|backup|restore|sync|offline|pwa|auth|login|account|user management|roles?|permissions?|workflow|integration|api|editor|upload|scheduler|reminder|budget|habit|expense|journal|notes?)\b/i,
  /\bwith (persistence|storage|charts?|streaks?|drag)/i,
  /\b(end-to-end|crud|full|complete)\b/i,
];

export interface SizingInput {
  title: string;
  description?: string;
  /** Number of backlog items consolidated into this feature. */
  sourceItems?: number;
  /** User-submitted items get the benefit of the doubt on value. */
  source?: string;
}

/** Is this item too small to be a standalone feature? */
export function isTrivial(input: SizingInput): boolean {
  // Several related small items consolidated together form one coherent feature.
  if ((input.sourceItems ?? 0) >= 3) return false;
  const text = `${input.title}`;
  if (ALWAYS_TRIVIAL.some((p) => p.test(text))) return true;
  const trivialHit = TRIVIAL_PATTERNS.some((p) => p.test(text));
  const capabilityHit = CAPABILITY_PATTERNS.some((p) => p.test(text));
  if (trivialHit && !capabilityHit) return true;
  // A one-line title with no description and no capability word is not a feature.
  const desc = (input.description || "").trim();
  if (!capabilityHit && desc.length < 40 && input.source !== "user") return true;
  return false;
}

/** Deterministic first estimate, used when no planner has scored the feature yet. */
export function estimateScores(input: SizingInput): FeatureScores {
  const text = `${input.title} ${input.description || ""}`;
  const capability = CAPABILITY_PATTERNS.filter((p) => p.test(text)).length;
  const trivial = isTrivial(input);
  const user = input.source === "user";
  const words = text.split(/\s+/).filter(Boolean).length;
  const base = trivial ? 2 : 5 + Math.min(3, capability);
  return {
    userImpact: clamp(base + (user ? 2 : 0)),
    productValue: clamp(base + (user ? 1 : 0)),
    technicalSignificance: clamp(trivial ? 2 : 4 + Math.min(4, Math.floor(words / 25))),
    completeness: clamp(trivial ? 2 : 6 + Math.min(3, capability)),
    dependencies: 2,
    effortIterations: trivial ? 1 : Math.max(2, Math.min(6, 2 + capability + Math.floor(words / 60))),
    risk: 3,
    roadmapRelevance: clamp(user ? 8 : trivial ? 3 : 6),
  };
}

/**
 * Value score 0-100. Rewards impact and completeness; penalises risk and
 * blocking dependencies. Effort is NOT a penalty on its own: a large feature
 * is not worse than a small one. Only effort beyond what the value justifies is.
 */
export function valueScore(s: FeatureScores): number {
  const benefit = (s.userImpact * 3 + s.productValue * 2.5 + s.technicalSignificance * 1.5 + s.completeness * 2 + s.roadmapRelevance * 1) / 10; // 0-10
  const drag = (s.risk * 0.6 + s.dependencies * 0.8) / 10; // 0-1.4
  const effortDrag = Math.max(0, s.effortIterations - benefit) * 0.3;
  return Math.round(Math.max(0, Math.min(100, (benefit - drag - effortDrag) * 10)));
}

export function sizeOf(input: SizingInput, s: FeatureScores): FeatureSize {
  if (isTrivial(input)) return "trivial";
  if (s.effortIterations <= 1 && s.completeness < 6) return "small";
  if (s.effortIterations >= 5) return "large";
  return "substantial";
}

/** Can this be selected as a feature on its own? */
export function selectable(size: FeatureSize | string | null | undefined): boolean {
  return size === "substantial" || size === "large";
}

function clamp(n: number, lo = 0, hi = 10) { return Math.max(lo, Math.min(hi, n)); }

/** Normalise scores the planner returned (missing or bad values → estimate). */
export function mergeScores(estimate: FeatureScores, given: Partial<Record<keyof FeatureScores, unknown>> | null | undefined): FeatureScores {
  const out = { ...estimate };
  if (!given) return out;
  for (const k of Object.keys(estimate) as Array<keyof FeatureScores>) {
    const v = Number(given[k]);
    if (Number.isFinite(v)) out[k] = k === "effortIterations" ? Math.max(1, Math.min(12, Math.round(v))) : clamp(v);
  }
  return out;
}
