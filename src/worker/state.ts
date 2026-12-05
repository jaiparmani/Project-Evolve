import { config } from "../core/config.js";
// Operating modes live in src/core/modes.ts.
// In-process view of the current cycle, for the dashboard. Mutual exclusion
// between processes is the DB lock in src/core/lock.ts, not this flag.
let isRunning = false;
let currentCycleId: string | null = null;

export function getWorkerStatus() {
  return {
    isRunning,
    currentCycleId,
    maxCyclesPerDay: config.evolution.maxCyclesPerDay,
  };
}

export function setRunning(val: boolean) { isRunning = val; }
export function getRunning() { return isRunning; }
export function setCycleId(id: string | null) { currentCycleId = id; }
