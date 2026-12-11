/**
 * Decision briefs: the only human-in-the-loop interface. Agents propose; the
 * owner approves or skips with one tap (Telegram link, or Mission Control).
 *
 *  - feature: the PM agent's proposal; approving adds it to the backlog.
 *  - retire:  the analyst saw an area go unused; approving queues a feature
 *             that removes it from the navigation (data kept, exportable).
 *  - model:   evals show a better free model for a task; approving switches it.
 *
 * Nothing is applied without approval. A brief is a short text with the
 * problem, the evidence, the recommendation and a confidence.
 */
import { createHmac, createHash, timingSafeEqual } from "crypto";
import { nanoid } from "nanoid";
import { sqlite } from "../db/index.js";
import { config } from "../core/config.js";
import { childLogger } from "../core/logger.js";

const log = childLogger("decisions");

export type DecisionKind = "feature" | "retire" | "model";
export interface Decision {
  id: string; kind: DecisionKind; title: string; brief: string; recommendation: string | null; confidence: number | null;
  payload: string | null; status: "pending" | "approved" | "skipped"; source: string; created_at: string; decided_at: string | null;
}
export interface FeaturePayload { description: string; acceptance: string[]; valueScore?: number }
export interface RetirePayload { area: string }
export interface ModelPayload { task: string; model: string; from: string | null }

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Add a brief unless the same title was proposed in the last 60 days. Returns null for a duplicate. */
export function proposeDecision(d: { kind: DecisionKind; title: string; brief: string; recommendation?: string; confidence?: number; payload?: unknown; source: string }, now = new Date()): Decision | null {
  const since = new Date(now.getTime() - 60 * 86_400_000).toISOString();
  const recent = sqlite.prepare("SELECT title FROM decisions WHERE kind = ? AND created_at >= ?").all(d.kind, since) as Array<{ title: string }>;
  if (recent.some((r) => norm(r.title) === norm(d.title))) return null;
  const row: Decision = {
    id: nanoid(10), kind: d.kind, title: d.title.slice(0, 200), brief: d.brief.slice(0, 2000), recommendation: d.recommendation?.slice(0, 500) ?? null,
    confidence: d.confidence === undefined ? null : Math.max(0, Math.min(100, Math.round(d.confidence))),
    payload: d.payload === undefined ? null : JSON.stringify(d.payload), status: "pending", source: d.source, created_at: now.toISOString(), decided_at: null,
  };
  sqlite.prepare("INSERT INTO decisions (id, kind, title, brief, recommendation, confidence, payload, status, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)")
    .run(row.id, row.kind, row.title, row.brief, row.recommendation, row.confidence, row.payload, row.source, row.created_at);
  return row;
}

export function getDecision(id: string): Decision | undefined {
  return sqlite.prepare("SELECT * FROM decisions WHERE id = ?").get(id) as Decision | undefined;
}
export function listDecisions(status?: Decision["status"], limit = 30): Decision[] {
  return (status
    ? sqlite.prepare("SELECT * FROM decisions WHERE status = ? ORDER BY created_at DESC LIMIT ?").all(status, limit)
    : sqlite.prepare("SELECT * FROM decisions ORDER BY created_at DESC LIMIT ?").all(limit)) as Decision[];
}

/** Approve (apply it) or skip. Deciding twice does nothing. Returns what happened. */
export async function decide(id: string, action: "approve" | "skip", now = new Date()): Promise<{ ok: boolean; message: string; decision?: Decision }> {
  const d = getDecision(id);
  if (!d) return { ok: false, message: "No such decision" };
  if (d.status !== "pending") return { ok: true, message: `Already ${d.status}`, decision: d };
  let message = "Skipped";
  if (action === "approve") {
    try { message = await apply(d); }
    catch (e) { return { ok: false, message: `Could not apply it: ${(e as Error).message}` }; }
  }
  sqlite.prepare("UPDATE decisions SET status = ?, decided_at = ? WHERE id = ?").run(action === "approve" ? "approved" : "skipped", now.toISOString(), id);
  log.info({ id, kind: d.kind, action }, "Decision made");
  return { ok: true, message, decision: getDecision(id) };
}

async function apply(d: Decision): Promise<string> {
  const p = d.payload ? JSON.parse(d.payload) : {};
  const { createFeature } = await import("../delivery/backlog.js");
  if (d.kind === "feature") {
    const fp = p as FeaturePayload;
    const f = createFeature({ title: d.title, description: fp.description, acceptance: fp.acceptance, kind: "feature", source: "user" });
    if (fp.valueScore) sqlite.prepare("UPDATE features SET value_score = ? WHERE id = ?").run(fp.valueScore, f.id);
    return `Added to the backlog: ${f.title}`;
  }
  if (d.kind === "retire") {
    const { area } = p as RetirePayload;
    const f = createFeature({
      title: `Retire the ${area} tool from the navigation`, kind: "enhancement", source: "user",
      description: `The owner approved retiring "${area}": remove it from the shared navigation and the home page, keep its data on disk and its API working so nothing is lost, and keep a link to export its data from Settings if one exists. Its tests are updated accordingly.`,
      acceptance: [`"${area}" no longer appears in the shared navigation or on the home page`, `The ${area} data and API still work (nothing is deleted)`],
    });
    sqlite.prepare("UPDATE features SET value_score = 60 WHERE id = ?").run(f.id);
    return `Queued: ${f.title}`;
  }
  if (d.kind === "model") {
    const { task, model } = p as ModelPayload;
    if (!/:free$/.test(model)) throw new Error("only free models can be switched to");
    const { setGatewayTaskModels } = await import("../llm/router.js");
    setGatewayTaskModels({ [task]: model });
    return `The ${task} agent now uses ${model}`;
  }
  throw new Error(`unknown kind ${d.kind}`);
}

// ---------- signed one-tap links (Telegram) ----------

function linkKey(): Buffer {
  return createHash("sha256").update(`decision-links:${process.env.EVOLVE_SESSION_SECRET || config.security.adminToken || "dev"}`).digest();
}
export const signDecision = (id: string) => createHmac("sha256", linkKey()).update(id).digest("base64url").slice(0, 32);
export function validDecisionSig(id: string, sig: unknown): boolean {
  const expected = signDecision(id);
  return typeof sig === "string" && sig.length === expected.length && timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}
export function decisionLink(id: string): string {
  const base = (process.env.RENDER_EXTERNAL_URL || process.env.EVOLVE_PUBLIC_URL || "").replace(/\/+$/, "");
  return `${base}/decide/${id}?sig=${signDecision(id)}`;
}

const ICON: Record<DecisionKind, string> = { feature: "💡", retire: "🧹", model: "🧠" };

/** Plain text for Telegram: the brief and a link to approve or skip. */
export function decisionText(d: Decision): string {
  return [
    `${ICON[d.kind]} Decision needed: ${d.title}`, "", d.brief,
    d.recommendation ? `\nRecommendation: ${d.recommendation}${d.confidence !== null ? ` (confidence ${d.confidence}%)` : ""}` : "",
    "", `Approve or skip: ${decisionLink(d.id)}`,
  ].filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n");
}

/** Send each new brief to Telegram (best effort). */
export async function announceDecisions(ds: Decision[]): Promise<void> {
  if (!ds.length) return;
  const { sendTelegram } = await import("../notify/telegram.js");
  for (const d of ds) await sendTelegram(decisionText(d));
}

/** The one-tap page: shows the brief; buttons POST back with the signature (link previews can't decide). */
export function decisionPage(d: Decision, sig: string, result?: string): string {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
  const pending = d.status === "pending" && !result;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Decision</title>
<style>:root{--bg:#f7f7f5;--card:#fff;--text:#1b1b1b;--muted:#666;--accent:#2457d6;--line:#ddd}@media (prefers-color-scheme:dark){:root{--bg:#111;--card:#1b1b1b;--text:#eee;--muted:#a0a0a0;--accent:#7aa2ff;--line:#333}}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,sans-serif;padding:16px}main{max-width:560px;margin:0 auto;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:24px}
h1{font-size:1.3rem;margin:0 0 12px}p{white-space:pre-wrap;margin:0 0 12px}.muted{color:var(--muted)}form{display:flex;gap:10px;margin-top:20px}
button{flex:1;min-height:48px;border-radius:10px;font:600 1rem system-ui;cursor:pointer;border:1px solid var(--line);background:transparent;color:var(--text)}button.primary{background:var(--accent);color:#fff;border:0}</style></head>
<body><main><h1>${esc(d.title)}</h1><p>${esc(d.brief)}</p>${d.recommendation ? `<p><strong>Recommendation:</strong> ${esc(d.recommendation)}${d.confidence !== null ? ` <span class="muted">(confidence ${d.confidence}%)</span>` : ""}</p>` : ""}
${pending ? `<form method="post"><input type="hidden" name="sig" value="${esc(sig)}"><button class="primary" name="action" value="approve">Approve</button><button name="action" value="skip">Skip</button></form>`
    : `<p class="muted" role="status">${esc(result ?? `Already ${d.status}.`)}</p>`}</main></body></html>`;
}
