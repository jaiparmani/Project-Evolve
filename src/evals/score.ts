/** Pure scoring: an agent's output against a case's expectation. No LLM calls. */
import type { CaseOutcome, PlanCase, QaCase, RecoveryCase, ReviewCase } from "./types.js";
import type { QaVerdict } from "../agents/qa.js";
import type { RecoveryDecision } from "../agents/recovery.js";
import type { FeaturePlan } from "../agents/architect.js";
import type { ReviewVerdict } from "../agents/critic.js";

/** Groups of regex alternatives that all must match the text; returns the groups that didn't. */
export function missingMentions(text: string, groups: string[][] = []): string[][] {
  return groups.filter((alts) => !alts.some((a) => { try { return new RegExp(a, "i").test(text); } catch { return text.toLowerCase().includes(a.toLowerCase()); } }));
}

const fmt = (g: string[][]) => g.map((alts) => alts.join(" | ")).join("; ");

export function scoreReview(c: ReviewCase, v: ReviewVerdict): CaseOutcome {
  const text = `${v.feedback}\n${v.criteria.map((x) => `${x.criterion}: ${x.evidence}`).join("\n")}`;
  if (v.approved !== c.expect.approved) {
    return { passed: false, model: v.model, detail: c.expect.approved ? `Rejected a good change: ${v.feedback.slice(0, 200)}` : "Approved a change with a bug (false approval)" };
  }
  // Explanation only matters when it rejects: it must name the actual problem.
  const missing = c.expect.approved ? [] : missingMentions(text, c.expect.mustMention);
  if (missing.length) return { passed: false, model: v.model, detail: `Rejected, but not for the real problem (missing: ${fmt(missing)})` };
  return { passed: true, model: v.model, detail: c.expect.approved ? "Approved a good change" : "Caught the bug" };
}

export function scoreQa(c: QaCase, v: QaVerdict & { model?: string }): CaseOutcome {
  if (v.skipped) return { passed: false, model: v.model, detail: `QA skipped: ${v.notes}` };
  if (v.works !== c.expect.works) {
    return { passed: false, model: v.model, detail: c.expect.works ? `False blocker: ${v.blockers[0]?.problem ?? ""}`.slice(0, 240) : "Missed the breakage" };
  }
  const text = v.blockers.map((b) => `${b.problem} ${b.evidence} ${b.fix}`).join("\n");
  const missing = c.expect.works ? [] : missingMentions(text, c.expect.mustMention);
  if (missing.length) return { passed: false, model: v.model, detail: `Blocked, but not for the real problem (missing: ${fmt(missing)})` };
  return { passed: true, model: v.model, detail: c.expect.works ? "Passed a working app" : "Found the breakage" };
}

export function scoreRecovery(c: RecoveryCase, d: RecoveryDecision & { model?: string }): CaseOutcome {
  const missing = missingMentions(`${d.diagnosis}\n${d.approach}`, c.expect.mustMention);
  return missing.length
    ? { passed: false, model: d.model, detail: `Diagnosis missed: ${fmt(missing)} — said: ${d.diagnosis.slice(0, 160)}` }
    : { passed: true, model: d.model, detail: "Found the root cause" };
}

export function scorePlan(c: PlanCase, p: FeaturePlan & { model?: string }): CaseOutcome {
  const e = c.expect;
  const ms = p.milestones ?? [];
  const problems: string[] = [];
  if (ms.length < e.minMilestones || ms.length > e.maxMilestones) problems.push(`${ms.length} milestones (want ${e.minMilestones}-${e.maxMilestones})`);
  ms.forEach((m, i) => {
    const files = (m.files?.create?.length ?? 0) + (m.files?.modify?.length ?? 0);
    if (files > e.maxFilesPerMilestone) problems.push(`milestone ${i + 1} touches ${files} files`);
    const n = m.acceptance?.length ?? 0;
    if (n < e.minCriteria || n > e.maxCriteria) problems.push(`milestone ${i + 1} has ${n} criteria`);
    if (!m.testPlan?.length) problems.push(`milestone ${i + 1} has no test plan`);
  });
  const missing = missingMentions(JSON.stringify(ms), e.mustMention);
  if (missing.length) problems.push(`plan never mentions ${fmt(missing)}`);
  return problems.length ? { passed: false, model: p.model, detail: problems.slice(0, 4).join("; ") } : { passed: true, model: p.model, detail: `${ms.length} well-sized milestones` };
}
