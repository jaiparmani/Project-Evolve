/**
 * Operating modes (Phase 2). They replace the old evolution modes and decide
 * which backlog items an iteration may pick:
 *
 *   paused        nothing runs on schedule (manual runs still allowed)
 *   feature       new features and enhancements of existing ones
 *   enhancement   + reliability, performance, accessibility, testing, security
 *   optimisation  + refactoring and architecture work
 *
 * Items a person added are eligible in every mode except paused: the operator
 * decided them. Switching mode is a DB write, no deploy needed.
 */
import { sqlite } from "../db/index.js";

export type OperatingMode = "paused" | "feature" | "enhancement" | "optimisation";
export const OPERATING_MODES: OperatingMode[] = ["paused", "feature", "enhancement", "optimisation"];

export type Kind = "feature" | "enhancement" | "reliability" | "refactor";
export const KINDS: Kind[] = ["feature", "enhancement", "reliability", "refactor"];

const MODE_KEY = "operating_mode";
const DEFAULT_MODE: OperatingMode = "feature";

/** Old evolution_mode values, mapped to the closest operating mode. */
const LEGACY: Record<string, OperatingMode> = {
  foundation: "enhancement",
  features: "feature",
  quality: "enhancement",
  polish: "enhancement",
};

export function normaliseMode(v: unknown): OperatingMode | null {
  const s = String(v ?? "").trim().toLowerCase();
  if ((OPERATING_MODES as string[]).includes(s)) return s as OperatingMode;
  if (s === "optimization") return "optimisation";
  return LEGACY[s] ?? null;
}

function readConfig(key: string): string | null {
  const row = sqlite.prepare("SELECT value FROM system_config WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function getOperatingMode(): OperatingMode {
  return normaliseMode(readConfig(MODE_KEY)) ?? normaliseMode(readConfig("evolution_mode")) ?? DEFAULT_MODE;
}

export function setOperatingMode(mode: OperatingMode): OperatingMode {
  if (!OPERATING_MODES.includes(mode)) throw new Error(`Invalid mode. Valid: ${OPERATING_MODES.join(", ")}`);
  sqlite.prepare(
    "INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(MODE_KEY, mode, new Date().toISOString());
  return mode;
}

const CATEGORY_KIND: Record<string, Kind> = {
  feature: "feature", features: "feature", interactive: "feature", tool: "feature", devtool: "feature",
  ui: "enhancement", ux: "enhancement", design: "enhancement", polish: "enhancement", usability: "enhancement",
  animation: "enhancement", docs: "enhancement", documentation: "enhancement", enhancement: "enhancement",
  accessibility: "reliability", performance: "reliability", security: "reliability", testing: "reliability",
  reliability: "reliability", correctness: "reliability", quality: "reliability", foundation: "reliability", bug: "reliability", fix: "reliability",
  architecture: "refactor", refactor: "refactor", refactoring: "refactor", self: "refactor", agent: "refactor",
};

export function normaliseKind(v: unknown): Kind | null {
  const s = String(v ?? "").trim().toLowerCase();
  return (KINDS as string[]).includes(s) ? (s as Kind) : null;
}

/** An item's kind: its own, or derived from its category. */
export function kindOf(item: { kind?: string | null; category?: string | null }): Kind {
  return normaliseKind(item.kind) ?? CATEGORY_KIND[String(item.category ?? "").toLowerCase()] ?? "feature";
}

const MODE_KINDS: Record<OperatingMode, Kind[]> = {
  paused: [],
  feature: ["feature", "enhancement"],
  enhancement: ["feature", "enhancement", "reliability"],
  optimisation: ["feature", "enhancement", "reliability", "refactor"],
};

export function kindsFor(mode: OperatingMode): Kind[] {
  return MODE_KINDS[mode];
}

/** May an iteration in this mode pick this item? */
export function eligibleInMode(mode: OperatingMode, item: { kind?: string | null; category?: string | null; source?: string | null }): boolean {
  if (mode === "paused") return false;
  if (item.source === "user") return true;
  return MODE_KINDS[mode].includes(kindOf(item));
}

export const MODE_INFO: Record<OperatingMode, { name: string; description: string }> = {
  paused: { name: "Paused", description: "Nothing runs on schedule" },
  feature: { name: "Feature", description: "New features and their enhancements" },
  enhancement: { name: "Enhancement", description: "Plus reliability, performance and accessibility" },
  optimisation: { name: "Optimisation", description: "Plus refactoring and architecture" },
};
