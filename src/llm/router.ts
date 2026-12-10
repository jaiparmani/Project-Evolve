import { LLMClient, type LLMMessage, type ModelInfo } from "./openrouter.js";
import { budgetedCall, type BudgetedResult } from "./budget.js";
import { childLogger } from "../core/logger.js";
import { config } from "../core/config.js";
import { sqlite } from "../db/index.js";

const log = childLogger("model-router");

export type TaskType =
  | "observe"
  | "strategize"
  | "plan"
  | "implement"
  | "review"
  | "classify"
  | "summarize"
  | "analyse";

const MODEL_PREFERENCES: Record<TaskType, string[]> = {
  observe: [
    "google/gemma-3-27b-it:free",
    "meta-llama/llama-3.3-70b-instruct:free",
    "qwen/qwen3-235b-a22b:free",
  ],
  strategize: [
    "deepseek/deepseek-r1-0528:free",
    "qwen/qwen3-235b-a22b:free",
    "meta-llama/llama-3.3-70b-instruct:free",
  ],
  // Planning returns a large JSON document from a big prompt; the reasoning
  // model is accurate but routinely times out, so it goes last.
  plan: [
    "qwen/qwen3-235b-a22b:free",
    "meta-llama/llama-3.3-70b-instruct:free",
    "deepseek/deepseek-r1-0528:free",
  ],
  implement: [
    "qwen/qwen3-235b-a22b:free",
    "deepseek/deepseek-r1-0528:free",
    "meta-llama/llama-3.3-70b-instruct:free",
  ],
  review: [
    "meta-llama/llama-3.3-70b-instruct:free",
    "qwen/qwen3-235b-a22b:free",
    "google/gemma-3-27b-it:free",
  ],
  classify: [
    "google/gemma-3-12b-it:free",
    "google/gemma-3-27b-it:free",
    "meta-llama/llama-3.3-70b-instruct:free",
  ],
  analyse: [
    "qwen/qwen3-235b-a22b:free",
    "meta-llama/llama-3.3-70b-instruct:free",
  ],
  summarize: [
    "google/gemma-3-12b-it:free",
    "google/gemma-3-27b-it:free",
    "meta-llama/llama-3.3-70b-instruct:free",
  ],
};

let cachedModels: ModelInfo[] | null = null;
let lastFetch = 0;

async function getAvailableModels(): Promise<Set<string>> {
  if (cachedModels && Date.now() - lastFetch < 3600_000) {
    return new Set(cachedModels.map((m) => m.id));
  }
  cachedModels = await new LLMClient().listFreeModels();
  lastFetch = Date.now();
  return new Set(cachedModels.map((m) => m.id));
}

export async function selectModel(task: TaskType): Promise<string> {
  const available = await getAvailableModels();
  const prefs = MODEL_PREFERENCES[task] || MODEL_PREFERENCES.classify;

  for (const model of prefs) {
    if (available.has(model)) {
      log.debug({ task, model }, "Selected model");
      return model;
    }
  }

  if (available.size > 0) {
    const fallback = [...available][0];
    log.warn({ task, fallback }, "No preferred model available, using fallback");
    return fallback;
  }

  return "openrouter/auto";
}

// ---------- Per-task models through the gateway ----------

/**
 * With no model, the gateway's OpenRouter keys use the free pool, which sends
 * each call to a random free model; some return a few dozen tokens of prose
 * for a code-writing prompt. Implement calls (large JSON with whole files)
 * therefore ask for a strong free model by default. The gateway honours a
 * requested model on OpenRouter keys; other providers use their own default.
 * Override per task with PUT /api/llm/models (saved) or LLM_MODEL_<TASK> (env).
 */
export const DEFAULT_GATEWAY_TASK_MODELS: Partial<Record<TaskType, string>> = {
  implement: "nvidia/nemotron-3.5-super-vl:free",
  // The recovery agent diagnoses code from evidence; a random free model (it got
  // a 1.7B one in production) returns prose or broken JSON instead.
  analyse: "nvidia/nemotron-3.5-super-vl:free",
  // Review left to the free pool was sometimes answered by a 1.7B model (Dec 2026):
  // the approval gate must not be a coin toss. Only OpenRouter keys honour this;
  // the gateway's other providers use their own (large) default models.
  review: "nvidia/nemotron-3.5-super-vl:free",
};

/**
 * Smallest model (billions of parameters) whose reply counts, per task. Smaller
 * replies are discarded and retried (see budget.ts minParamsB). Routine tasks
 * (classify, summarize) take anything.
 */
export const MIN_PARAMS_B: Partial<Record<TaskType, number>> = {
  plan: 20, implement: 20, review: 20, analyse: 20, strategize: 20,
};

/**
 * Where a call goes when its model times out, errors or returns unusable JSON.
 * Implement calls were the main cause of failed iterations: the slow model
 * often ran past the gateway's ~300 s limit, losing the whole attempt.
 * "" = the gateway's own choice.
 */
export const GATEWAY_FALLBACK_MODELS: Partial<Record<TaskType, string[]>> = {
  implement: ["nvidia/nemotron-3-ultra-550b-a55b:free", ""],
  analyse: ["nvidia/nemotron-3-ultra-550b-a55b:free", "baidu/ernie-5.5-flash-preview:free"],
  plan: [""],
  review: ["nvidia/nemotron-3-ultra-550b-a55b:free", ""],
};
const TASK_MODELS_KEY = "llm_task_models";
const TASKS: TaskType[] = ["observe", "strategize", "plan", "implement", "review", "classify", "summarize", "analyse"];

export function gatewayTaskModels(): Partial<Record<TaskType, string>> {
  const out: Partial<Record<TaskType, string>> = { ...DEFAULT_GATEWAY_TASK_MODELS };
  for (const t of TASKS) {
    const v = process.env[`LLM_MODEL_${t.toUpperCase()}`];
    if (v !== undefined) out[t] = v.trim();
  }
  try {
    const row = sqlite.prepare("SELECT value FROM system_config WHERE key = ?").get(TASK_MODELS_KEY) as { value: string } | undefined;
    const saved = row ? JSON.parse(row.value) as Record<string, unknown> : {};
    for (const t of TASKS) if (typeof saved[t] === "string") out[t] = (saved[t] as string).trim();
  } catch { /* a corrupt saved value: defaults apply */ }
  for (const t of TASKS) if (out[t] === "") delete out[t]; // "" = let the gateway choose
  return out;
}

/** Save per-task models. An empty string means "let the gateway choose"; null removes the override. */
export function setGatewayTaskModels(patch: Record<string, unknown>): Partial<Record<TaskType, string>> {
  const row = sqlite.prepare("SELECT value FROM system_config WHERE key = ?").get(TASK_MODELS_KEY) as { value: string } | undefined;
  let saved: Record<string, string> = {};
  try { saved = row ? JSON.parse(row.value) : {}; } catch { saved = {}; }
  for (const [task, model] of Object.entries(patch)) {
    if (!TASKS.includes(task as TaskType)) throw new Error(`Unknown task: ${task}`);
    if (model === null) { delete saved[task]; continue; }
    if (typeof model !== "string" || model.length > 200 || /\s/.test(model.trim())) throw new Error(`Invalid model for ${task}`);
    saved[task] = model.trim();
  }
  sqlite.prepare("INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .run(TASK_MODELS_KEY, JSON.stringify(saved), new Date().toISOString());
  return gatewayTaskModels();
}

/**
 * The model to ask for. Through the gateway we pin nothing unless LLM_MODEL is
 * set: the gateway picks a live model per key. Direct to OpenRouter we use the
 * first preferred free model that is listed. One model only: trying a list of
 * models in turn multiplied every failure into several billed requests.
 */
async function modelForTask(task: TaskType): Promise<string> {
  if (config.llm.provider === "gateway" && config.llm.gateway.token) return gatewayTaskModels()[task] || config.llm.model || "";
  if (config.llm.model) return config.llm.model;
  const prefs = MODEL_PREFERENCES[task] || MODEL_PREFERENCES.classify;
  const available = await getAvailableModels();
  return prefs.find((m) => available.has(m)) || "openrouter/free";
}

/**
 * One logical LLM call for an agent. All limits, retries and accounting are in
 * budget.ts; this only picks the model. Throws LLMCallError on any failure.
 */
export async function chatForTask<T = Record<string, unknown>>(
  task: TaskType,
  messages: LLMMessage[],
  opts: { maxTokens?: number; jsonMode?: boolean; timeoutMs?: number; minParamsB?: number } = {}
): Promise<BudgetedResult<T>> {
  const model = await modelForTask(task);
  const viaGateway = config.llm.provider === "gateway" && !!config.llm.gateway.token;
  const fallbackModels = viaGateway ? (GATEWAY_FALLBACK_MODELS[task] ?? []).filter((m) => m !== model) : [];
  return budgetedCall<T>(task, messages, { model, fallbackModels, maxTokens: opts.maxTokens, timeoutMs: opts.timeoutMs, jsonMode: opts.jsonMode, minParamsB: opts.minParamsB ?? MIN_PARAMS_B[task] });
}
