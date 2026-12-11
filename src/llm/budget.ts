import { gzipSync, gunzipSync } from "zlib";
/**
 * LLM Budget Manager: the only path from Project Evolve to the LLM gateway.
 *
 * Every HTTP request (first tries and retries alike) passes a pre-flight check
 * against hard limits that no prompt or agent can change:
 *   - circuit breaker (opened by quota errors, rate limits, or repeated failures)
 *   - HTTP requests and tokens per iteration
 *   - HTTP requests, tokens and spend per day; tokens per month
 *   - requests per agent per day
 * and every request is written to the llm_calls ledger, including failures,
 * timeouts and refusals, so usage can be audited after the fact.
 *
 * Retry policy: at most `maxAttemptsPerCall` HTTP requests per logical call.
 * A retry only happens after a 5xx, a network error/timeout, or unparseable
 * JSON. A 429 never retries: it opens the breaker. There is no model fan-out.
 */
import { AsyncLocalStorage } from "async_hooks";
import { createHash } from "crypto";
import { nanoid } from "nanoid";
import { sqlite } from "../db/index.js";
import { config } from "../core/config.js";
import { childLogger } from "../core/logger.js";
import { LLMClient, LLMHttpError, extractJson, type LLMMessage } from "./openrouter.js";
import { quotaErrorFrom, pauseForQuota, quotaPause, isQuotaError } from "./quota.js";

const log = childLogger("llm-budget");

// ---------- Errors ----------

/**
 * quota / breaker / unavailable: the gateway can't serve us right now.
 * budget: a hard limit refused the request (scope says which one).
 * invalid_response: the model answered, but not with usable JSON.
 */
export type LLMFailureKind = "quota" | "breaker" | "budget" | "unavailable" | "invalid_response";

export class LLMCallError extends Error {
  constructor(
    message: string,
    public kind: LLMFailureKind,
    /** "global" = not caused by this iteration's work (breaker, quota, daily caps, outage). */
    public scope: "global" | "iteration" = "global",
    public resetAt: string | null = null,
    /** HTTP status of the failed request, when there was one (the retry engine classifies by it). */
    public httpStatus: number | null = null,
  ) {
    super(message);
    this.name = "LLMCallError";
  }
}

/** True when the iteration must stop: the LLM can't (or may not) be called. */
export function isLLMStop(e: unknown): boolean {
  if (isQuotaError(e)) return true;
  return e instanceof LLMCallError && e.kind !== "invalid_response";
}

/** True when the stop was not the current idea's fault, so it shouldn't use up one of its attempts. */
export function isGlobalLLMStop(e: unknown): boolean {
  if (isQuotaError(e)) return true;
  return e instanceof LLMCallError && e.kind !== "invalid_response" && e.scope === "global";
}

/** Use in agent catch blocks: these errors must end the iteration, never degrade into filler work. */
export function rethrowIfLLMStop(e: unknown) {
  if (isLLMStop(e)) throw e;
}

// ---------- Policy ----------

export interface BudgetPolicy {
  maxCallsPerIteration: number;
  maxTokensPerIteration: number;
  maxAttemptsPerCall: number;
  maxCallsPerDay: number;
  maxTokensPerDay: number;
  maxTokensPerMonth: number;
  maxUsdPerDay: number;
  breakerFailureThreshold: number;
  breakerCooldownMinutes: number;
  breakerMaxCooldownMinutes: number;
  /** Max HTTP requests per agent (task) per UTC day. */
  agentDailyCaps: Record<string, number>;
  /** Max HTTP requests per agent within one iteration (e.g. a feature is planned once). */
  agentIterationCaps: Record<string, number>;
}

const DEFAULT_AGENT_ITERATION_CAPS: Record<string, number> = {
  // A run may spend many requests, and one phase may need several of them
  // (e.g. several implement attempts and corrections for one milestone).
  plan: 3, implement: 20, review: 16, strategize: 2, observe: 2, analyse: 6,
};

const DEFAULT_AGENT_CAPS: Record<string, number> = {
  observe: 24, strategize: 12, plan: 24, implement: 48, review: 48, analyse: 20, classify: 10, summarize: 10,
};

export function defaultPolicy(): BudgetPolicy {
  return { ...config.budget, agentDailyCaps: { ...DEFAULT_AGENT_CAPS }, agentIterationCaps: { ...DEFAULT_AGENT_ITERATION_CAPS } };
}

const POLICY_KEY = "budget_policy";
const POSITIVE_INT_KEYS: Array<keyof BudgetPolicy> = [
  "maxCallsPerIteration", "maxTokensPerIteration", "maxAttemptsPerCall", "maxCallsPerDay", "maxTokensPerDay",
  "maxTokensPerMonth", "breakerFailureThreshold", "breakerCooldownMinutes", "breakerMaxCooldownMinutes",
];

/** The effective policy: env defaults, overridden by values saved from the dashboard. */
export function getPolicy(): BudgetPolicy {
  const policy = defaultPolicy();
  const raw = getConfig(POLICY_KEY);
  if (!raw) return policy;
  try {
    const saved = JSON.parse(raw) as Partial<BudgetPolicy>;
    for (const k of POSITIVE_INT_KEYS) {
      const v = Number(saved[k]);
      if (Number.isFinite(v) && v > 0) (policy[k] as number) = Math.floor(v);
    }
    if (Number.isFinite(Number(saved.maxUsdPerDay)) && Number(saved.maxUsdPerDay) >= 0) policy.maxUsdPerDay = Number(saved.maxUsdPerDay);
    for (const field of ["agentDailyCaps", "agentIterationCaps"] as const) {
      const caps = saved[field];
      if (!caps || typeof caps !== "object") continue;
      for (const [agent, cap] of Object.entries(caps)) {
        const v = Number(cap);
        if (Number.isFinite(v) && v >= 0) policy[field][agent] = Math.floor(v);
      }
    }
  } catch { /* ignore a corrupt saved policy: env defaults apply */ }
  // Never allow a policy that permits unbounded retries.
  policy.maxAttemptsPerCall = Math.min(policy.maxAttemptsPerCall, 3);
  return policy;
}

/** Save dashboard overrides. Only known numeric fields are kept. */
export function setPolicy(patch: Partial<BudgetPolicy>): BudgetPolicy {
  const current = getConfig(POLICY_KEY);
  let saved: Record<string, unknown> = {};
  try { saved = current ? JSON.parse(current) : {}; } catch { saved = {}; }
  for (const k of [...POSITIVE_INT_KEYS, "maxUsdPerDay" as const]) {
    if (patch[k] === undefined) continue;
    const v = Number(patch[k]);
    if (!Number.isFinite(v) || v < 0 || (k !== "maxUsdPerDay" && v === 0)) throw new Error(`Invalid value for ${k}`);
    saved[k] = v;
  }
  for (const field of ["agentDailyCaps", "agentIterationCaps"] as const) {
    const caps = patch[field];
    if (!caps) continue;
    for (const [agent, cap] of Object.entries(caps)) {
      const v = Number(cap);
      if (!Number.isFinite(v) || v < 0) throw new Error(`Invalid value for ${field}.${agent}`);
    }
    saved[field] = { ...(saved[field] as object || {}), ...caps };
  }
  putConfig(POLICY_KEY, JSON.stringify(saved));
  return getPolicy();
}

// ---------- Iteration context ----------

interface IterationContext {
  iterationId: string;
  signal?: AbortSignal;
  /** Prefix for the ledger's agent name, e.g. "eval:" so eval calls never use a delivery agent's caps. */
  agentPrefix?: string;
}
const iterationStore = new AsyncLocalStorage<IterationContext>();

/** Run fn with every LLM call inside it attributed to (and limited by) this iteration. */
export function runInIteration<T>(ctx: IterationContext, fn: () => Promise<T>): Promise<T> {
  return iterationStore.run(ctx, fn);
}

export function currentIterationId(): string | null {
  return iterationStore.getStore()?.iterationId ?? null;
}

// ---------- system_config helpers (synchronous) ----------

function getConfig(key: string): string | null {
  const row = sqlite.prepare("SELECT value FROM system_config WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

function putConfig(key: string, value: string) {
  sqlite.prepare(
    "INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(key, value, new Date().toISOString());
}

// ---------- Circuit breaker ----------

interface BreakerState {
  state: "closed" | "open";
  until: string | null;
  consecutiveFailures: number;
  /** How many times it has opened since the last success; drives the cooldown backoff. */
  openCount: number;
  reason: string;
  openedAt: string | null;
}

const BREAKER_KEY = "llm_breaker";
const CLOSED: BreakerState = { state: "closed", until: null, consecutiveFailures: 0, openCount: 0, reason: "", openedAt: null };

function readBreaker(): BreakerState {
  const raw = getConfig(BREAKER_KEY);
  if (!raw) return { ...CLOSED };
  try { return { ...CLOSED, ...(JSON.parse(raw) as Partial<BreakerState>) }; } catch { return { ...CLOSED }; }
}

function writeBreaker(b: BreakerState) {
  putConfig(BREAKER_KEY, JSON.stringify(b));
}

export type BreakerView = "closed" | "open" | "half_open";

/** closed: calls allowed. open: refused until `until`. half_open: cooldown passed, the next call is a trial. */
export function breakerStatus(): BreakerState & { view: BreakerView } {
  const b = readBreaker();
  if (b.state === "closed") return { ...b, view: "closed" };
  const until = b.until ? Date.parse(b.until) : NaN;
  return { ...b, view: Number.isFinite(until) && until > Date.now() ? "open" : "half_open" };
}

export function openBreaker(reason: string, resetAt?: string | null) {
  const b = readBreaker();
  const policy = getPolicy();
  const openCount = b.openCount + 1;
  const cooldownMin = Math.min(policy.breakerCooldownMinutes * 2 ** (openCount - 1), policy.breakerMaxCooldownMinutes);
  const fromReset = resetAt ? Date.parse(resetAt) : NaN;
  const until = Number.isFinite(fromReset) && fromReset > Date.now() ? fromReset : Date.now() + cooldownMin * 60_000;
  const next: BreakerState = {
    state: "open",
    until: new Date(until).toISOString(),
    consecutiveFailures: b.consecutiveFailures,
    openCount,
    reason: reason.slice(0, 300),
    openedAt: new Date().toISOString(),
  };
  writeBreaker(next);
  log.warn({ until: next.until, reason: next.reason, openCount }, "LLM circuit breaker OPEN");
  audit("llm_breaker_open", `${next.reason} (until ${next.until})`);
}

/** Close it by hand (dashboard) or after a successful trial call. */
export function closeBreaker(reason = "manual") {
  const b = readBreaker();
  if (b.state === "closed" && b.consecutiveFailures === 0 && b.openCount === 0) return;
  writeBreaker({ ...CLOSED });
  if (b.state === "open") {
    log.info({ reason }, "LLM circuit breaker closed");
    audit("llm_breaker_closed", reason);
  }
}

function recordFailure(reason: string) {
  const b = readBreaker();
  const policy = getPolicy();
  // A failed trial call in half-open reopens it straight away with a longer cooldown.
  if (b.state === "open") { openBreaker(`Trial call failed: ${reason}`); return; }
  const failures = b.consecutiveFailures + 1;
  writeBreaker({ ...b, consecutiveFailures: failures });
  if (failures >= policy.breakerFailureThreshold) openBreaker(`${failures} consecutive failed LLM requests; last: ${reason}`);
}

function recordSuccess() {
  const b = readBreaker();
  if (b.state === "open") closeBreaker("trial call succeeded");
  else if (b.consecutiveFailures || b.openCount) writeBreaker({ ...CLOSED });
}

function audit(action: string, details: string) {
  try {
    sqlite.prepare("INSERT INTO audit_log (id, action, details, cycle_id, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(nanoid(), action, details.slice(0, 1000), currentIterationId(), new Date().toISOString());
  } catch { /* audit must never break a call */ }
}

// ---------- Ledger ----------

/** Rows that represent a real HTTP request to the gateway. */
const SPENT = "status IN ('ok', 'error', 'pending')";

function startOfUtcDay(d = new Date()) { return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString(); }
function startOfUtcMonth(d = new Date()) { return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString(); }

interface Totals { calls: number; tokens: number; cost: number }

function totals(where: string, ...params: unknown[]): Totals {
  const row = sqlite.prepare(
    `SELECT count(*) AS calls, coalesce(sum(input_tokens + output_tokens), 0) AS tokens, coalesce(sum(estimated_cost), 0) AS cost FROM llm_calls WHERE ${SPENT} AND ${where}`,
  ).get(...params) as Totals;
  return row;
}

export function iterationUsage(iterationId: string): Totals {
  return totals("iteration_id = ?", iterationId);
}

/**
 * Requests that may still be made today and this iteration, for estimating
 * whether a piece of work fits before starting it.
 */
export function remainingCalls(iterationId = currentIterationId()): { iteration: number; day: number; available: number } {
  const policy = getPolicy();
  const day = Math.max(0, policy.maxCallsPerDay - totals("created_at >= ?", startOfUtcDay()).calls);
  const iteration = iterationId ? Math.max(0, policy.maxCallsPerIteration - iterationUsage(iterationId).calls) : Infinity;
  return { iteration, day, available: Math.min(iteration, day) };
}

/** HTTP requests the current iteration may still make (Infinity outside an iteration). */
export function remainingIterationCalls(iterationId = currentIterationId()): number {
  if (!iterationId) return Infinity;
  return Math.max(0, getPolicy().maxCallsPerIteration - iterationUsage(iterationId).calls);
}

function ledgerInsert(row: {
  agent: string; model: string; attempt: number; status: string; promptHash: string; error?: string; inputTokens?: number;
}): string {
  const id = nanoid();
  sqlite.prepare(
    `INSERT INTO llm_calls (id, iteration_id, agent, model, attempt, status, input_tokens, tokens_estimated, prompt_hash, error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
  ).run(id, currentIterationId(), row.agent, row.model || "gateway-default", row.attempt, row.status, row.inputTokens ?? 0, row.promptHash, row.error ?? null, new Date().toISOString());
  return id;
}

function ledgerFinish(id: string, f: {
  status: "ok" | "error"; httpStatus?: number | null; inputTokens: number; outputTokens: number; estimated: boolean;
  cost: number; durationMs: number; model?: string; error?: string | null;
}) {
  sqlite.prepare(
    `UPDATE llm_calls SET status = ?, http_status = ?, input_tokens = ?, output_tokens = ?, tokens_estimated = ?, estimated_cost = ?,
       duration_ms = ?, model = coalesce(?, model), error = ? WHERE id = ?`,
  ).run(f.status, f.httpStatus ?? null, f.inputTokens, f.outputTokens, f.estimated ? 1 : 0, f.cost, Math.round(f.durationMs), f.model ?? null, f.error ?? null, id);
}

/** Keep the old model_usage table filled for the dashboard's existing usage list. */
function legacyUsage(agent: string, model: string, inputTokens: number, outputTokens: number, cost: number, ms: number) {
  try {
    sqlite.prepare(
      "INSERT INTO model_usage (id, cycle_id, agent, model, input_tokens, output_tokens, estimated_cost, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(nanoid(), currentIterationId(), agent, model, inputTokens, outputTokens, cost, Math.round(ms), new Date().toISOString());
  } catch { /* the cycle row may not exist (e.g. tests); usage is in llm_calls regardless */ }
}

// ---------- Pre-flight ----------

const estimateTokens = (messages: LLMMessage[]) => Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 4);

/** Throws LLMCallError if this request may not be made. Records the refusal in the ledger. */
function preflight(agent: string, messages: LLMMessage[], model: string, attempt: number, promptHash: string) {
  const refuse = (kind: LLMFailureKind, scope: "global" | "iteration", msg: string, resetAt: string | null = null): never => {
    ledgerInsert({ agent, model, attempt, status: "refused", promptHash, error: msg });
    log.warn({ agent, kind, scope, msg }, "LLM request refused by budget manager");
    throw new LLMCallError(msg, kind, scope, resetAt);
  };

  const signal = iterationStore.getStore()?.signal;
  if (signal?.aborted) refuse("unavailable", "iteration", "Iteration was cancelled");

  const pause = quotaPause();
  if (pause) refuse("quota", "global", `LLM quota used up until ${pause.until}: ${pause.reason}`, pause.until);

  const b = breakerStatus();
  if (b.view === "open") refuse("breaker", "global", `Circuit breaker open until ${b.until}: ${b.reason}`, b.until);

  const policy = getPolicy();
  const estimate = estimateTokens(messages);
  const iterationId = currentIterationId();
  if (iterationId) {
    const it = iterationUsage(iterationId);
    if (it.calls >= policy.maxCallsPerIteration) refuse("budget", "iteration", `Iteration request limit reached (${it.calls}/${policy.maxCallsPerIteration})`);
    if (it.tokens + estimate > policy.maxTokensPerIteration) refuse("budget", "iteration", `Iteration token limit would be exceeded (${it.tokens}+~${estimate} > ${policy.maxTokensPerIteration})`);
  }

  const day = totals("created_at >= ?", startOfUtcDay());
  const tomorrow = new Date(Date.parse(startOfUtcDay()) + 86_400_000).toISOString();
  if (day.calls >= policy.maxCallsPerDay) refuse("budget", "global", `Daily request limit reached (${day.calls}/${policy.maxCallsPerDay})`, tomorrow);
  if (day.tokens + estimate > policy.maxTokensPerDay) refuse("budget", "global", `Daily token limit would be exceeded (${day.tokens}+~${estimate} > ${policy.maxTokensPerDay})`, tomorrow);
  if (policy.maxUsdPerDay > 0 && day.cost >= policy.maxUsdPerDay) refuse("budget", "global", `Daily spend limit reached ($${day.cost.toFixed(4)}/$${policy.maxUsdPerDay})`, tomorrow);

  const month = totals("created_at >= ?", startOfUtcMonth());
  if (month.tokens + estimate > policy.maxTokensPerMonth) refuse("budget", "global", `Monthly token limit would be exceeded (${month.tokens}/${policy.maxTokensPerMonth})`);

  const iterCap = policy.agentIterationCaps[agent];
  if (iterationId && iterCap !== undefined) {
    const used = totals("iteration_id = ? AND agent = ?", iterationId, agent).calls;
    if (used >= iterCap) refuse("budget", "iteration", `The ${agent} agent's limit for this iteration is reached (${used}/${iterCap})`);
  }

  const cap = policy.agentDailyCaps[agent];
  if (cap !== undefined) {
    const used = totals("agent = ? AND created_at >= ?", agent, startOfUtcDay()).calls;
    if (used >= cap) refuse("budget", "global", `Daily limit for the ${agent} agent reached (${used}/${cap})`, tomorrow);
  }
}

// ---------- Transcripts (for replay) ----------

/** Judgement calls are recorded so any of them can be re-run on another model (src/evals/replay.ts). */
const TRANSCRIBED = /(^|:)(review|analyse|plan|strategize)$/;
const MAX_TRANSCRIPTS = 150;

function recordTranscript(callId: string, agent: string, model: string, messages: LLMMessage[], reply: string) {
  if (!TRANSCRIBED.test(agent) || process.env.EVOLVE_TRANSCRIPTS === "false") return;
  try {
    const payload = gzipSync(Buffer.from(JSON.stringify({ messages, reply: reply.slice(0, 40_000) }))).toString("base64");
    sqlite.prepare("INSERT OR REPLACE INTO llm_transcripts (call_id, agent, model, payload, created_at) VALUES (?, ?, ?, ?, ?)").run(callId, agent, model, payload, new Date().toISOString());
    sqlite.prepare("DELETE FROM llm_transcripts WHERE call_id NOT IN (SELECT call_id FROM llm_transcripts ORDER BY created_at DESC LIMIT ?)").run(MAX_TRANSCRIPTS);
  } catch (e) { log.warn({ error: (e as Error).message }, "Could not record transcript"); }
}

export function readTranscript(callId: string): { agent: string; model: string | null; messages: LLMMessage[]; reply: string } | null {
  const row = sqlite.prepare("SELECT agent, model, payload FROM llm_transcripts WHERE call_id = ?").get(callId) as { agent: string; model: string | null; payload: string } | undefined;
  if (!row) return null;
  const d = JSON.parse(gunzipSync(Buffer.from(row.payload, "base64")).toString()) as { messages: LLMMessage[]; reply: string };
  return { agent: row.agent, model: row.model, ...d };
}

// ---------- The call ----------

let client: LLMClient | null = null;
/** Tests can swap the transport; production never calls this. */
export function __setClientForTests(c: LLMClient | null) { client = c; }
function transport(): LLMClient { return (client ??= new LLMClient()); }

export interface BudgetedCallOptions {
  /** Which model to ask for; "" lets the gateway choose. */
  model?: string;
  /**
   * Models for the retries of this call, in order: a timeout, server error,
   * refused model or invalid JSON is retried on the next one instead of the
   * same model. Each request is still budgeted. Allows up to 3 requests.
   */
  fallbackModels?: string[];
  maxTokens?: number;
  timeoutMs?: number;
  /** Parse the reply as JSON (re-asking once if it isn't, as the retry). */
  jsonMode?: boolean;
  expectKey?: string;
  /**
   * Smallest model (billions of parameters, read off the served model's name)
   * whose reply counts. The gateway's free pool sometimes answers with a 1–2B
   * model; for judgement calls (review, QA, diagnosis, planning) such a reply is
   * discarded and the call retried, which lands on another key/model.
   */
  minParamsB?: number;
}

/**
 * Parameter count in billions read off a model id, or null when the name doesn't say.
 * "lfm-3-1.7b" → 1.7, "nemotron-3-nano-omni-30b-a3b" → 30 (a3b is the active
 * count of a mixture-of-experts model, not its size), "gpt-oss-120b" → 120.
 */
export function modelParamsB(model: string): number | null {
  const name = model.toLowerCase().split("/").pop() ?? "";
  let best: number | null = null;
  for (const m of name.matchAll(/(?:^|[-_:.])(a)?(\d+(?:\.\d+)?)b(?=$|[-_:.])/g)) {
    if (m[1]) continue; // active parameters
    const n = Number(m[2]);
    if (best === null || n > best) best = n;
  }
  return best;
}

/** True when a reply from this model is too small to trust for the call. */
export function tooSmall(model: string, minParamsB?: number): boolean {
  if (!minParamsB) return false;
  const n = modelParamsB(model);
  return n !== null && n < minParamsB;
}

export interface BudgetedResult<T = unknown> {
  content: string;
  data: T;
  meta: { model: string; inputTokens: number; outputTokens: number; estimatedCost: number };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Make one logical LLM call within the budget. Throws LLMCallError on any
 * refusal or failure; callers must not catch-and-continue on isLLMStop().
 */
export async function budgetedCall<T = Record<string, unknown>>(
  agent: string,
  messages: LLMMessage[],
  opts: BudgetedCallOptions = {},
): Promise<BudgetedResult<T>> {
  agent = (iterationStore.getStore()?.agentPrefix ?? "") + agent;
  const chain = [opts.model ?? "", ...(opts.fallbackModels ?? [])].filter((m, i, a) => a.indexOf(m) === i);
  const promptHash = createHash("sha256").update(agent + "\n" + chain[0] + "\n" + JSON.stringify(messages)).digest("hex").slice(0, 32);
  const maxAttempts = Math.min(3, Math.max(getPolicy().maxAttemptsPerCall, chain.length));
  let msgs = messages;
  let lastError: LLMCallError | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const model = chain[Math.min(attempt - 1, chain.length - 1)];
    const nextIsOtherModel = attempt < maxAttempts && chain[Math.min(attempt, chain.length - 1)] !== model;
    preflight(agent, msgs, model, attempt, promptHash);
    const inputEstimate = estimateTokens(msgs);
    const rowId = ledgerInsert({ agent, model, attempt, status: "pending", promptHash, inputTokens: inputEstimate });
    const t0 = Date.now();
    let res: Awaited<ReturnType<LLMClient["chat"]>>;

    try {
      res = await transport().chat(msgs, {
        model, maxTokens: opts.maxTokens, timeout: opts.timeoutMs, signal: iterationStore.getStore()?.signal,
      });
    } catch (err) {
      const ms = Date.now() - t0;
      const e = err as Error;
      const status = err instanceof LLMHttpError ? err.status : null;
      const cancelled = iterationStore.getStore()?.signal?.aborted;
      const msg = cancelled ? "cancelled" : e.name === "TimeoutError" || e.name === "AbortError" ? `timed out after ${Math.round(ms / 1000)}s` : e.message;
      ledgerFinish(rowId, { status: "error", httpStatus: status, inputTokens: inputEstimate, outputTokens: 0, estimated: true, cost: 0, durationMs: ms, error: msg.slice(0, 500) });

      if (cancelled) throw new LLMCallError("Iteration was cancelled", "unavailable", "iteration");

      if (status === 429) {
        // Never retry a 429. A quota reply pauses until its reset; any other rate limit opens the breaker.
        const quota = quotaErrorFrom(status, (err as LLMHttpError).body);
        if (quota) {
          pauseForQuota(quota);
          // No reset time from the gateway still means a known end to the pause
          // (pauseForQuota's fallback). Passing it on lets the engine schedule a
          // resume; with null the run stopped for the whole day (Dec 2026).
          const until = quota.resetAt ?? quotaPause()?.until ?? null;
          openBreaker(`Gateway quota exhausted: ${quota.message}`, until);
          throw new LLMCallError(`LLM quota used up${until ? ` until ${until}` : ""}`, "quota", "global", until);
        }
        // A plain rate limit is transient: it is never retried here (no tight
        // loop), but counts towards the breaker, and the delivery retry engine
        // backs off (30 s, 60 s, … with jitter) before trying the operation again.
        recordFailure(`Rate limited (429): ${msg.slice(0, 200)}`);
        throw new LLMCallError(`Rate limited by the LLM gateway: ${msg.slice(0, 200)}`, "unavailable", "global", null, 429);
      }

      recordFailure(msg.slice(0, 200));
      // A model the provider refuses (4xx) is worth one try on another model.
      const retryable = status === null || status >= 500 || nextIsOtherModel;
      lastError = new LLMCallError(`LLM request failed (${agent}): ${msg.slice(0, 300)}`, "unavailable", "global", null, status);
      if (!retryable) throw lastError;
      if (attempt < maxAttempts) { await sleep(2000); continue; }
      throw lastError;
    }

    const ms = Date.now() - t0;
    const estimated = !res.usageReported;
    const inputTokens = res.usageReported ? res.inputTokens : inputEstimate;
    const outputTokens = res.usageReported ? res.outputTokens : Math.ceil(res.content.length / 4);
    const cost = res.cost ?? 0;
    ledgerFinish(rowId, { status: "ok", httpStatus: 200, inputTokens, outputTokens, estimated, cost, durationMs: ms, model: res.model });
    legacyUsage(agent, res.model, inputTokens, outputTokens, cost, ms);
    recordSuccess();

    const meta = { model: res.model, inputTokens, outputTokens, estimatedCost: cost };
    if (tooSmall(res.model, opts.minParamsB) && attempt < maxAttempts) {
      // Discard and retry: the next request rotates to another key, usually another model.
      lastError = new LLMCallError(`The ${agent} reply came from ${res.model}, smaller than the ${opts.minParamsB}B this call needs`, "invalid_response", "iteration");
      sqlite.prepare("UPDATE llm_calls SET error = ? WHERE id = ?").run(`discarded: model too small (${res.model})`, rowId);
      continue;
    }
    recordTranscript(rowId, agent, res.model, msgs, res.content);
    if (!opts.jsonMode) return { content: res.content, data: res.content as unknown as T, meta };
    try {
      return { content: res.content, data: extractJson(res.content, opts.expectKey) as T, meta };
    } catch {
      lastError = new LLMCallError(`The ${agent} model did not return valid JSON`, "invalid_response", "iteration");
      sqlite.prepare("UPDATE llm_calls SET error = ? WHERE id = ?").run("invalid JSON", rowId);
      msgs = [
        ...messages,
        { role: "assistant", content: res.content.slice(0, 1000) },
        { role: "user", content: "That was not valid JSON. Reply with ONLY a JSON object, no prose or code fences." },
      ];
    }
  }
  throw lastError ?? new LLMCallError(`LLM call failed (${agent})`, "unavailable", "global");
}

// ---------- Status for the API/dashboard ----------

export function budgetStatus() {
  const policy = getPolicy();
  const day = totals("created_at >= ?", startOfUtcDay());
  const month = totals("created_at >= ?", startOfUtcMonth());
  const byAgent = sqlite.prepare(
    `SELECT agent, count(*) AS calls, coalesce(sum(input_tokens + output_tokens), 0) AS tokens FROM llm_calls WHERE ${SPENT} AND created_at >= ? GROUP BY agent`,
  ).all(startOfUtcDay()) as Array<{ agent: string; calls: number; tokens: number }>;
  const failedToday = (sqlite.prepare("SELECT count(*) AS n FROM llm_calls WHERE status = 'error' AND created_at >= ?").get(startOfUtcDay()) as { n: number }).n;
  const refusedToday = (sqlite.prepare("SELECT count(*) AS n FROM llm_calls WHERE status = 'refused' AND created_at >= ?").get(startOfUtcDay()) as { n: number }).n;
  const breaker = breakerStatus();
  return {
    policy,
    today: { ...day, failed: failedToday, refused: refusedToday, resetsAt: new Date(Date.parse(startOfUtcDay()) + 86_400_000).toISOString() },
    month,
    byAgent,
    breaker: { state: breaker.view, until: breaker.until, reason: breaker.reason, consecutiveFailures: breaker.consecutiveFailures },
    quotaPause: quotaPause(),
  };
}

export function recentCalls(limit = 50) {
  return sqlite.prepare("SELECT * FROM llm_calls ORDER BY created_at DESC LIMIT ?").all(Math.min(Math.max(limit, 1), 500));
}

/** True when an iteration could make at least one request right now (no LLM call is made). */
export function canSpend(): { ok: true } | { ok: false; reason: string; until: string | null } {
  const pause = quotaPause();
  if (pause) return { ok: false, reason: `LLM quota used up: ${pause.reason}`, until: pause.until };
  const b = breakerStatus();
  if (b.view === "open") return { ok: false, reason: `Circuit breaker open: ${b.reason}`, until: b.until };
  const policy = getPolicy();
  const day = totals("created_at >= ?", startOfUtcDay());
  const tomorrow = new Date(Date.parse(startOfUtcDay()) + 86_400_000).toISOString();
  if (day.calls >= policy.maxCallsPerDay) return { ok: false, reason: `Daily request limit reached (${day.calls}/${policy.maxCallsPerDay})`, until: tomorrow };
  if (day.tokens >= policy.maxTokensPerDay) return { ok: false, reason: "Daily token limit reached", until: tomorrow };
  if (policy.maxUsdPerDay > 0 && day.cost >= policy.maxUsdPerDay) return { ok: false, reason: "Daily spend limit reached", until: tomorrow };
  return { ok: true };
}
