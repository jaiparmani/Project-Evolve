/**
 * Golden-task eval cases: frozen inputs to one agent with a known correct outcome.
 * Cases live as JSON in evals/cases/*.json (an array per file). See docs/EVALS.md.
 *
 * `mustMention` is a list of groups; each group is a list of regex alternatives
 * (case-insensitive), and every group must match the agent's explanation.
 */
import type { RuntimeProbe } from "../delivery/runtime.js";
import type { RecoveryInput } from "../agents/recovery.js";

interface Base {
  id: string;
  /** Short human description of what the case checks. */
  title: string;
  /** Where it came from: "production:<iteration id>", "planted:<bug>", "synthetic". */
  source: string;
  /** "good" = the agent should accept / find nothing; "bug" = it should catch the planted or real problem. */
  kind: "good" | "bug";
}

export interface ReviewCase extends Base {
  agent: "review";
  input: {
    feature: { title: string; description: string };
    milestone: { title: string; description: string };
    acceptance: string[];
    patch: string;
  };
  expect: { approved: boolean; mustMention?: string[][] };
}

export interface QaCase extends Base {
  agent: "qa";
  input: {
    feature: { title: string; description: string };
    milestone: { title: string; description: string };
    acceptance: string[];
    focusPaths: string[];
    runtime: RuntimeProbe;
  };
  expect: { works: boolean; mustMention?: string[][] };
}

export interface RecoveryCase extends Base {
  agent: "recovery";
  input: RecoveryInput;
  expect: { mustMention: string[][] };
}

export interface PlanCase extends Base {
  agent: "plan";
  input: {
    feature: { title: string; description: string; acceptance?: string[] };
    ctx: { files: Array<{ path: string; size: number }>; scripts: Record<string, string>; dependencies: string[]; testConvention: string; outline: string };
  };
  expect: { minMilestones: number; maxMilestones: number; maxFilesPerMilestone: number; minCriteria: number; maxCriteria: number; mustMention?: string[][] };
}

export type EvalCase = ReviewCase | QaCase | RecoveryCase | PlanCase;
export type EvalAgent = EvalCase["agent"];

export interface CaseOutcome {
  passed: boolean;
  /** Why it passed or failed, short. */
  detail: string;
  /** The model that actually answered. */
  model?: string;
}
