/**
 * QA agent (user acceptance tester): judges the milestone the way a user meets it,
 * from the RUNNING app, not from the diff. The code reviewer reads the patch; this
 * agent reads what the server actually sends — the page HTML, the scripts the
 * browser loads (with their HTTP status and content type), the API responses those
 * scripts read — and walks each acceptance criterion as a user journey.
 *
 * It exists because a change can pass unit tests and code review while the page is
 * dead in a browser (a script that 404s, a button wired to an id the page doesn't
 * have, a new page nothing links to).
 *
 * One "review" request, only after the code review approved. Only concrete
 * blockers with evidence from the served app reject; an unreadable reply does not
 * block (the deterministic runtime gate already covers hard breakage).
 */
import { chatForTask } from "../llm/router.js";
import { rethrowIfLLMStop } from "../llm/budget.js";
import { config } from "../core/config.js";
import type { RuntimeProbe } from "../delivery/runtime.js";

export interface QaFinding { journey: string; problem: string; evidence: string; fix: string }
export interface QaVerdict { works: boolean; blockers: QaFinding[]; notes: string; skipped?: boolean }

const MAX_PROMPT = 30_000;

/** The served app as text: each page with its assets, scripts and API samples, trimmed to fit. */
export function describeServedApp(probe: RuntimeProbe, focusPaths: string[]): string {
  const focus = new Set(focusPaths);
  const pages = [...probe.results].filter((r) => r.snapshot).sort((a, b) => Number(focus.has(b.path)) - Number(focus.has(a.path)));
  const parts: string[] = [];
  let budget = MAX_PROMPT;
  for (const r of pages) {
    const s = r.snapshot!;
    const full = focus.has(r.path) || r.path === "/";
    const block = [
      `### PAGE ${r.path}${r.finalPath ? ` (→ ${r.finalPath})` : ""} — HTTP ${r.status}`,
      ...(r.problems?.length ? [`Detected problems:\n${r.problems.map((p) => `- ${p}`).join("\n")}`] : []),
      `Assets: ${s.assets.map((a) => `${a.kind} ${a.path} → ${a.status} ${a.contentType.split(";")[0]}`).join("; ") || "none"}`,
      ...(full ? [`HTML:\n${s.html.slice(0, 3500)}`] : []),
      ...(full ? s.scripts.filter((x) => !/\/nav\.js$/.test(x.path)).map((x) => `Script ${x.path}:\n${x.text.slice(0, 3000)}`) : []),
      ...s.apis.map((a) => `API GET ${a.path} → ${a.status}: ${a.sample.slice(0, 300)}`),
    ].join("\n");
    if (block.length > budget) { parts.push(block.slice(0, Math.max(0, budget))); break; }
    parts.push(block);
    budget -= block.length;
  }
  return parts.join("\n\n");
}

export async function acceptanceTest(input: {
  feature: { title: string; description: string };
  milestone: { title: string; description: string };
  acceptance: string[];
  runtime: RuntimeProbe | null;
  focusPaths: string[];
}): Promise<QaVerdict> {
  const rt = input.runtime;
  if (!rt || !rt.started || !rt.results.some((r) => r.snapshot)) {
    return { works: true, blockers: [], notes: "No running pages to test (API-only change or runtime check off)", skipped: true };
  }
  const prompt = `You are QA testing a web app milestone as a USER would, before it ships.
You cannot click, but you have exactly what the server sends to a browser: page HTML,
the scripts and stylesheets it loads (with HTTP status), and responses of the APIs the scripts call.
The app is mounted under /app/; relative URLs resolve against <base href="/app/">.

FEATURE: ${input.feature.title}
${input.feature.description.slice(0, 600)}

MILESTONE: ${input.milestone.title}
${input.milestone.description.slice(0, 600)}

ACCEPTANCE CRITERIA:
${input.acceptance.map((a, i) => `${i + 1}. ${a}`).join("\n")}

THE RUNNING APP:
${describeServedApp(rt, input.focusPaths)}

For each criterion, walk the user journey: can a user FIND the page (linked from navigation),
does the page LOAD its script, does the script find the elements it uses (ids in the HTML),
call an API route that exists, and render the result? Does the user get feedback on errors?

Return JSON:
{
  "works": true/false,
  "blockers": [ { "journey": "what the user tries", "problem": "what goes wrong", "evidence": "quote the HTML/script/status that proves it", "fix": "concrete change, naming the file" } ],
  "notes": "short summary"
}

Rules:
- A blocker is something that makes a criterion fail for a real user in a browser, proven by the material above. Quote the evidence.
- Do NOT report style, wording, missing polish, or things you cannot see (e.g. POST handlers not shown). When unsure, it is not a blocker.
- works=false only if there is at least one blocker.`;
  try {
    const r = await chatForTask("review", [
      { role: "system", content: "You are a meticulous QA engineer testing what users actually get. Reply with ONLY valid JSON." },
      { role: "user", content: prompt },
    ], { jsonMode: true, timeoutMs: config.evolution.agentTimeoutSeconds * 1000 });
    const d = (r as { data: Record<string, unknown> }).data;
    const blockers = Array.isArray(d.blockers) ? (d.blockers as Array<Record<string, unknown>>).map((b) => ({
      journey: String(b.journey ?? "").slice(0, 300), problem: String(b.problem ?? "").slice(0, 500),
      evidence: String(b.evidence ?? "").slice(0, 500), fix: String(b.fix ?? "").slice(0, 500),
    })).filter((b) => b.problem && b.evidence) : [];
    return { works: blockers.length === 0, blockers: blockers.slice(0, 6), notes: String(d.notes ?? "").slice(0, 800) };
  } catch (e) {
    rethrowIfLLMStop(e);
    return { works: true, blockers: [], notes: "QA reply could not be read; relying on the deterministic runtime gate", skipped: true };
  }
}

/** The QA verdict as a verification check. */
export function qaCheck(v: QaVerdict): { id: string; name: string; passed: boolean; detail: string } {
  return {
    id: "user_acceptance", name: "Works for a user (QA agent)", passed: v.works,
    detail: v.works ? (v.skipped ? `Skipped: ${v.notes}` : `Passed: ${v.notes || "user journeys work"}`)
      : `QA found ${v.blockers.length} blocker(s) in the running app:\n${v.blockers.map((b, i) => `${i + 1}. ${b.journey}: ${b.problem}\n   Evidence: ${b.evidence}\n   Fix: ${b.fix}`).join("\n")}`.slice(0, 2500),
  };
}
