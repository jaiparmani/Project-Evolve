import { LLMClient, type LLMMessage, type ModelInfo } from "./openrouter.js";
import { budgetedCall, type BudgetedResult } from "./budget.js";
import { childLogger } from "../core/logger.js";
import { config } from "../core/config.js";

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

/**
 * The model to ask for. Through the gateway we pin nothing unless LLM_MODEL is
 * set: the gateway picks a live model per key. Direct to OpenRouter we use the
 * first preferred free model that is listed. One model only: trying a list of
 * models in turn multiplied every failure into several billed requests.
 */
async function modelForTask(task: TaskType): Promise<string> {
  if (config.llm.provider === "gateway" && config.llm.gateway.token) return config.llm.model || "";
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
  opts: { maxTokens?: number; jsonMode?: boolean; timeoutMs?: number } = {}
): Promise<BudgetedResult<T>> {
  const model = await modelForTask(task);
  return budgetedCall<T>(task, messages, { model, maxTokens: opts.maxTokens, timeoutMs: opts.timeoutMs, jsonMode: opts.jsonMode });
}
