/**
 * Standalone worker (no HTTP). It uses the same scheduler, DB lock and LLM
 * budget as the server, so running both can never execute two iterations at
 * once or run a slot twice. On Render the server alone is enough.
 */
import { childLogger } from "../core/logger.js";
import { startScheduler, stopScheduler } from "../core/scheduler.js";
import { ensureProjectAndRunCycle } from "../api/routes.js";

const log = childLogger("worker");

startScheduler(() => ensureProjectAndRunCycle());

const stop = (sig: string) => { log.info({ sig }, "Worker shutting down"); stopScheduler(); process.exit(0); };
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));

// Keep the process alive; the scheduler's timer is unref'd.
setInterval(() => {}, 1 << 30);
