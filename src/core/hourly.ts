/**
 * Background jobs that run after every scheduler slot (hourly, from the
 * in-process timer or the external tick). Each is cheap, decides for itself
 * whether it is due, and never throws.
 */
import { childLogger } from "./logger.js";

const log = childLogger("hourly");

export async function runHourlyJobs(): Promise<void> {
  const jobs: Array<[string, () => Promise<unknown>]> = [
    ["health habits", async () => (await import("../integrations/health.js")).autofillHabits()],
    ["product loop", async () => (await import("../product/loop.js")).runProductLoop()],
    ["nightly evals", async () => (await import("../evals/nightly.js")).maybeRunNightlyEvals()],
  ];
  for (const [name, job] of jobs) {
    try { await job(); } catch (e) { log.warn({ job: name, error: (e as Error).message }, "Hourly job failed"); }
  }
}
