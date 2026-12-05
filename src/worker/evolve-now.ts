/**
 * Run one iteration now from the command line. Goes through the same lock and
 * LLM budget checks as the scheduler, so it cannot overlap a running cycle.
 */
import "../core/config.js";
import { childLogger } from "../core/logger.js";
import { startScheduler, runIteration, stopScheduler } from "../core/scheduler.js";
import { ensureProjectAndRunCycle } from "../api/routes.js";

const log = childLogger("evolve-now");

async function main() {
  startScheduler(() => ensureProjectAndRunCycle());
  const outcome = await runIteration("manual");
  stopScheduler();
  log.info(outcome, "Manual iteration finished");
  process.exit(outcome.status === "ran" && outcome.result?.status === "completed" ? 0 : 1);
}

main().catch((e) => {
  log.error({ error: e.message }, "Evolution failed");
  process.exit(1);
});
