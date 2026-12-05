/**
 * Test setup shared by the control-plane tests. Each test file runs in its own
 * process (node --test), so each gets a fresh temp DB and its own fake gateway.
 * Env must be set before any src/ module is imported: config reads it once.
 */
import { createServer, type Server } from "http";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

export function setupEnv(extra: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "evolve-test-"));
  Object.assign(process.env, {
    EVOLVE_DB_PATH: join(dir, "test.db"),
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    LLM_PROVIDER: "gateway",
    LLM_GATEWAY_TOKEN: "test-token",
    LLM_MODEL: "fake-model",
    EVOLVE_MAX_REQUESTS_PER_CYCLE: "6",
    EVOLVE_MAX_TOKENS_PER_CYCLE: "60000",
    EVOLVE_MAX_ATTEMPTS_PER_CALL: "2",
    EVOLVE_MAX_CALLS_PER_DAY: "60",
    EVOLVE_MAX_TOKENS_PER_DAY: "400000",
    EVOLVE_MAX_TOKENS_PER_MONTH: "8000000",
    EVOLVE_DAILY_BUDGET_USD: "0",
    EVOLVE_BREAKER_FAILURES: "3",
    EVOLVE_BREAKER_COOLDOWN_MINUTES: "30",
    EVOLVE_MAX_CYCLES_PER_DAY: "0",
    EVOLVE_SCHEDULER_INTERVAL_MINUTES: "60",
    ...extra,
  });
  return dir;
}

export interface FakeReply { status: number; body: unknown }

export const okReply = (content: string, usage = { prompt_tokens: 10, completion_tokens: 5 }): FakeReply => ({
  status: 200,
  body: { model: "fake-model", choices: [{ message: { content } }], usage },
});
export const errorReply = (status: number, body: unknown = { error: { message: "boom" } }): FakeReply => ({ status, body });
export const quotaReply = (resetAt = new Date(Date.now() + 3_600_000).toISOString()): FakeReply => ({
  status: 429,
  body: { error: { code: "rate_limited", message: "All keys are over quota", reset_at: resetAt } },
});

/** A local OpenAI-compatible stub. Replies are served in queue order; it counts every HTTP request. */
export class FakeGateway {
  requests = 0;
  queue: FakeReply[] = [];
  /** Request bodies, in order (to check what an agent was told). */
  bodies: string[] = [];
  private server: Server;

  constructor() {
    this.server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        this.bodies.push(body);
        this.requests++;
        const r = this.queue.shift() ?? okReply("{}");
        res.writeHead(r.status, { "content-type": "application/json" });
        res.end(typeof r.body === "string" ? r.body : JSON.stringify(r.body));
      });
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    const addr = this.server.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    process.env.LLM_GATEWAY_URL = url;
    return url;
  }

  reply(...r: FakeReply[]) { this.queue.push(...r); }
  reset() { this.requests = 0; this.queue = []; this.bodies = []; }
  stop() { return new Promise<void>((r) => this.server.close(() => r())); }
}
