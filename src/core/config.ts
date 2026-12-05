import { existsSync, readFileSync } from "fs";
import { resolve } from "path";

function loadEnv() {
  const envPath = resolve(process.cwd(), ".env");
  if (existsSync(envPath)) {
    const lines = readFileSync(envPath, "utf-8").split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      const val = trimmed.slice(eqIdx + 1).trim();
      if (!process.env[key]) process.env[key] = val;
    }
  }
}

loadEnv();

function env(key: string, fallback?: string): string {
  const v = process.env[key] ?? fallback;
  if (v === undefined) throw new Error(`Missing env: ${key}`);
  return v;
}

function envInt(key: string, fallback: number): number {
  const v = process.env[key];
  return v ? parseInt(v, 10) : fallback;
}

export const config = {
  llm: {
    provider: env("LLM_PROVIDER", "gateway") as "gateway" | "openrouter" | "direct",
    gateway: {
      url: env("LLM_GATEWAY_URL", "https://llm-gateway.brain-store.workers.dev"),
      token: env("LLM_GATEWAY_TOKEN", ""),
    },
    openrouter: {
      apiKey: env("OPENROUTER_API_KEY", ""),
      baseUrl: "https://openrouter.ai/api/v1",
    },
    model: env("LLM_MODEL", ""),
  },

  db: {
    url: env("DATABASE_URL", `sqlite://./data/evolve.db`),
  },

  git: {
    branch: env("EVOLVE_BRANCH", "evolve/auto"),
    remote: env("GITHUB_REMOTE", "origin"),
  },

  evolution: {
    // Scheduled runs per UTC day (default 1; 0 = no limit). Retries of a run and
    // manual "run now" iterations don't count. Can be changed from the API.
    maxCyclesPerDay: envInt("EVOLVE_MAX_CYCLES_PER_DAY", 1),
    cycleTimeoutMinutes: envInt("EVOLVE_CYCLE_TIMEOUT_MINUTES", 20),
    /** "delivery" = feature-level delivery engine (src/delivery); "legacy" = the old one-idea cycle. */
    engine: env("EVOLVE_ENGINE", "delivery") as "delivery" | "legacy",
    buildTimeoutSeconds: envInt("EVOLVE_BUILD_TIMEOUT_SECONDS", 600),
    /** Timeout for feature planning and review calls. Slow gateway models need ~2 minutes to plan. */
    agentTimeoutSeconds: envInt("EVOLVE_AGENT_TIMEOUT_SECONDS", 300),
    maxBuildRetries: envInt("EVOLVE_MAX_BUILD_RETRIES", 2),
  },

  /**
   * Hard LLM limits, enforced by src/llm/budget.ts before every HTTP request
   * to the gateway (retries included). Defaults can be overridden per
   * deployment with these env vars, or at runtime from the dashboard (stored
   * in system_config "budget_policy").
   */
  budget: {
    /** HTTP requests to the gateway per iteration (cycle). */
    maxCallsPerIteration: envInt("EVOLVE_MAX_REQUESTS_PER_CYCLE", 40),
    maxTokensPerIteration: envInt("EVOLVE_MAX_TOKENS_PER_CYCLE", 1_000_000),
    /** HTTP attempts for one logical call: 1 = never retry, 2 = one retry on 5xx/network/bad JSON. */
    maxAttemptsPerCall: envInt("EVOLVE_MAX_ATTEMPTS_PER_CALL", 2),
    maxCallsPerDay: envInt("EVOLVE_MAX_CALLS_PER_DAY", 60),
    maxTokensPerDay: envInt("EVOLVE_MAX_TOKENS_PER_DAY", 1_200_000),
    maxTokensPerMonth: envInt("EVOLVE_MAX_TOKENS_PER_MONTH", 8_000_000),
    /** 0 = no spend limit (free models report no cost). */
    maxUsdPerDay: parseFloat(env("EVOLVE_DAILY_BUDGET_USD", "0")),
    /** Consecutive failed requests that open the circuit breaker. */
    breakerFailureThreshold: envInt("EVOLVE_BREAKER_FAILURES", 3),
    breakerCooldownMinutes: envInt("EVOLVE_BREAKER_COOLDOWN_MINUTES", 30),
    breakerMaxCooldownMinutes: envInt("EVOLVE_BREAKER_MAX_COOLDOWN_MINUTES", 360),
  },

  scheduler: {
    /** Minutes between scheduled iterations once the scheduler is enabled (it starts disabled). */
    intervalMinutes: envInt("EVOLVE_SCHEDULER_INTERVAL_MINUTES", 60),
    /** Lock lease; a heartbeat renews it while an iteration runs. */
    leaseMinutes: envInt("EVOLVE_LOCK_LEASE_MINUTES", 10),
  },

  security: {
    /** Required (Bearer token) for every non-GET /api request. Unset in production = mutations refused. */
    adminToken: env("EVOLVE_ADMIN_TOKEN", ""),
    /** Comma-separated origins allowed to call the API cross-origin. Empty = same-origin only. */
    corsOrigins: env("EVOLVE_CORS_ORIGINS", ""),
  },

  server: {
    port: envInt("PORT", 3000),
    nodeEnv: env("NODE_ENV", "development"),
  },

  app: {
    dir: resolve(process.cwd(), env("EVOLVE_APP_DIR", "./evolving-app")),
  },

  deploy: {
    strategy: env("DEPLOY_STRATEGY", "local") as "local" | "docker" | "custom",
    port: envInt("DEPLOY_PORT", 3001),
    healthUrl: env("DEPLOY_HEALTH_URL", "http://localhost:3001/health"),
    command: env("DEPLOY_COMMAND", ""),
  },
} as const;
