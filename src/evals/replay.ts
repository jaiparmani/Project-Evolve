/**
 * Replay a recorded judgement call (review, analyse, plan, strategize) with the
 * same messages, optionally on another model, to compare answers side by side.
 * Uses the normal budgeted path, logged as eval:replay.
 */
import { budgetedCall, readTranscript, runInIteration } from "../llm/budget.js";
import { sqlite } from "../db/index.js";

export function listTranscripts(limit = 30) {
  return sqlite.prepare("SELECT call_id, agent, model, created_at FROM llm_transcripts ORDER BY created_at DESC LIMIT ?").all(Math.min(Math.max(limit, 1), 150));
}

export async function replayCall(callId: string, model = ""): Promise<{ callId: string; agent: string; original: { model: string | null; reply: string }; replay: { model: string; reply: string } }> {
  const t = readTranscript(callId);
  if (!t) throw new Error(`No transcript recorded for call ${callId}`);
  // Only free models may be requested ($0 budget): an explicit model must be a ":free" id.
  if (model && !model.endsWith(":free")) throw new Error("Only free models (ids ending in :free) can be requested");
  const r = await runInIteration({ iterationId: `replay-${callId}`, agentPrefix: "eval:" }, () =>
    budgetedCall<string>("replay", t.messages, { model, timeoutMs: 300_000 }));
  return { callId, agent: t.agent, original: { model: t.model, reply: t.reply }, replay: { model: r.meta.model, reply: r.content } };
}
