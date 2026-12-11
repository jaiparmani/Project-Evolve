import { config } from "../core/config.js";
import { childLogger } from "../core/logger.js";
import { Agent, fetch as undiciFetch } from "undici";

const log = childLogger("llm");

/**
 * Node's fetch gives up after 300 s without response headers ("fetch failed").
 * The gateway may take longer than that for one call: it gives each provider
 * key 90 s and moves on to the next, so slow implement calls (600 s budget)
 * were cut off just as a later key answered (Dec 2026). The per-call
 * AbortSignal is the only time limit for LLM requests.
 */
const llmDispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0, keepAliveTimeout: 10_000 });

export interface LLMMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LLMResponse {
  content: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCost: number;
}

export interface ModelInfo {
  id: string;
  name: string;
  contextLength: number;
  pricing: { prompt: string; completion: string };
}

function getEndpoint(): { url: string; headers: Record<string, string> } {
  const provider = config.llm.provider;

  if (provider === "gateway" && config.llm.gateway.token) {
    return {
      url: `${config.llm.gateway.url}/v1/chat/completions`,
      headers: {
        Authorization: `Bearer ${config.llm.gateway.token}`,
        "Content-Type": "application/json",
      },
    };
  }

  if (config.llm.openrouter.apiKey) {
    return {
      url: `${config.llm.openrouter.baseUrl}/chat/completions`,
      headers: {
        Authorization: `Bearer ${config.llm.openrouter.apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://project-evolve.local",
        "X-Title": "Project Evolve",
      },
    };
  }

  if (config.llm.gateway.url) {
    return {
      url: `${config.llm.gateway.url}/v1/chat/completions`,
      headers: {
        Authorization: `Bearer ${config.llm.gateway.token}`,
        "Content-Type": "application/json",
      },
    };
  }

  throw new Error("No LLM provider configured. Set LLM_GATEWAY_TOKEN or OPENROUTER_API_KEY.");
}

/** Non-2xx reply from the LLM endpoint. The budget layer decides whether it is retryable. */
export class LLMHttpError extends Error {
  constructor(public status: number, public body: string) {
    super(`LLM ${status}: ${body.slice(0, 300)}`);
    this.name = "LLMHttpError";
  }
}

/**
 * Raw transport to the gateway. Exactly one HTTP request per chat() call: no
 * retries, no model fan-out, no JSON re-asks. All of that, and every limit,
 * lives in src/llm/budget.ts, which is the only module allowed to use this.
 */
export class LLMClient {
  async listFreeModels(): Promise<ModelInfo[]> {
    try {
      const res = await fetch("https://openrouter.ai/api/v1/models", { signal: AbortSignal.timeout(15000) });
      if (!res.ok) return [];
      const data = (await res.json()) as { data: ModelInfo[] };
      return data.data.filter(
        (m) =>
          m.id.includes(":free") ||
          (m.pricing?.prompt === "0" && m.pricing?.completion === "0")
      );
    } catch {
      log.warn("Could not fetch models list");
      return [];
    }
  }

  async chat(
    messages: LLMMessage[],
    opts: { model?: string; maxTokens?: number; temperature?: number; timeout?: number; signal?: AbortSignal } = {}
  ): Promise<LLMResponse & { cost: number | null; usageReported: boolean }> {
    const { url, headers } = getEndpoint();
    const model = opts.model || config.llm.model || "";

    const body: Record<string, unknown> = {
      messages,
      max_tokens: opts.maxTokens || 4096,
      temperature: opts.temperature ?? 0.7,
    };
    if (model) body.model = model;
    // response_format is not sent: many free models reject it. extractJson() parses plain text.

    const timeoutSignal = AbortSignal.timeout(opts.timeout || 30000);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;

    log.debug({ url, model }, "LLM request");
    const res = await undiciFetch(url, { method: "POST", headers, body: JSON.stringify(body), signal, dispatcher: llmDispatcher });
    if (!res.ok) throw new LLMHttpError(res.status, await res.text().catch(() => ""));

    const data = (await res.json()) as Record<string, any>;
    const choices = data.choices || [];
    if (!choices.length) throw new LLMError("No choices returned");
    const usage = data.usage || {};
    return {
      content: choices[0]?.message?.content || "",
      model: data.model || model || "unknown",
      inputTokens: usage.prompt_tokens || 0,
      outputTokens: usage.completion_tokens || 0,
      estimatedCost: typeof usage.cost === "number" ? usage.cost : 0,
      cost: typeof usage.cost === "number" ? usage.cost : null,
      usageReported: typeof usage.prompt_tokens === "number",
    };
  }
}

export class LLMError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LLMError";
  }
}

export class RateLimitError extends LLMError {
  constructor(message: string) {
    super(message);
    this.name = "RateLimitError";
  }
}

export function extractJson(text: string, expectKey?: string): Record<string, unknown> {
  let cleaned = text.replace(/<think>.*?<\/think>/gis, "");
  cleaned = cleaned.replace(/```(?:json)?|```/g, "");

  try {
    const parsed = JSON.parse(cleaned);
    if (typeof parsed === "object" && parsed !== null) return parsed;
  } catch {}

  const spans = jsonSpans(cleaned);
  let fallback: Record<string, unknown> | null = null;

  for (const span of spans) {
    try {
      const parsed = JSON.parse(span);
      if (typeof parsed !== "object" || parsed === null) continue;
      if (!expectKey || expectKey in parsed) return parsed;
      if (!fallback) fallback = parsed;
    } catch {}
  }

  if (fallback) return fallback;
  // Last resort: repair the usual breakage of long replies (raw newlines in
  // strings, trailing commas, a reply cut off mid-way) instead of discarding it.
  const start = cleaned.indexOf("{");
  if (start >= 0) {
    try {
      const parsed = JSON.parse(repairJson(cleaned.slice(start)));
      if (typeof parsed === "object" && parsed !== null) return parsed;
    } catch {}
  }
  throw new LLMError("Could not extract JSON from response");
}

/**
 * Best-effort repair of a JSON object: escapes control characters inside
 * strings, drops trailing commas, and if the text is cut off, keeps everything
 * up to the last complete value and closes the open brackets. A truncated
 * {"changes":[{a},{b},{c... becomes {"changes":[{a},{b}]}.
 */
export function repairJson(text: string): string {
  let out = "";
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  // Where the text was last cut-safe: after a complete value, with its stack.
  let safeLen = 0;
  let safeStack: string[] = [];
  const CTRL: Record<string, string> = { "\n": "\\n", "\r": "\\r", "\t": "\\t" };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) { escaped = false; out += ch; continue; }
      if (ch === "\\") { escaped = true; out += ch; continue; }
      if (ch === '"') { inString = false; out += ch; continue; }
      if (ch < " ") { out += CTRL[ch] ?? ""; continue; }
      out += ch;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === "{" || ch === "[") { stack.push(ch === "{" ? "}" : "]"); out += ch; continue; }
    if (ch === "}" || ch === "]") {
      out = out.replace(/,\s*$/, "");
      if (stack.length === 0) break;
      out += stack.pop();
      if (stack.length === 0) return out;
      safeLen = out.length; safeStack = [...stack];
      continue;
    }
    out += ch;
  }
  // Cut off: keep what was complete and close what is still open.
  const kept = out.slice(0, safeLen).replace(/,\s*$/, "");
  return kept + [...safeStack].reverse().join("");
}

function jsonSpans(text: string): string[] {
  const spans: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start >= 0) spans.push(text.slice(start, i + 1));
      }
    }
  }
  return spans;
}
