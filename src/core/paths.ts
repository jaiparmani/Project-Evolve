import { existsSync, realpathSync } from "fs";
import { dirname, isAbsolute, relative, resolve, sep } from "path";

/**
 * Agents may only write inside the app directory they were given. These path
 * segments are refused even inside it: git internals, installed packages and
 * secrets files.
 */
const FORBIDDEN_SEGMENTS = new Set([".git", "node_modules"]);
const FORBIDDEN_NAME = /^\.env(\..*)?$/i;

export class PathViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathViolationError";
  }
}

/** The deepest existing ancestor of p, resolved through symlinks. */
function realAncestor(p: string): string {
  let cur = p;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return cur;
    cur = parent;
  }
  return realpathSync(cur);
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Resolve an agent-supplied relative path against root and refuse anything
 * that would land outside root: absolute paths, "../" escapes, and symlinks
 * that point out of the tree. Returns the absolute path to write.
 */
export function resolveInside(root: string, requested: string): string {
  if (typeof requested !== "string" || !requested.trim()) throw new PathViolationError("Empty path");
  if (requested.includes("\0")) throw new PathViolationError(`Invalid path: ${JSON.stringify(requested)}`);
  if (isAbsolute(requested) || /^[a-zA-Z]:[\\/]/.test(requested)) throw new PathViolationError(`Absolute paths are not allowed: ${requested}`);

  const rootAbs = resolve(root);
  const target = resolve(rootAbs, requested);
  if (!inside(rootAbs, target)) throw new PathViolationError(`Path escapes the app directory: ${requested}`);

  const parts = relative(rootAbs, target).split(sep);
  if (parts.some((s) => FORBIDDEN_SEGMENTS.has(s))) throw new PathViolationError(`Writing under ${parts.find((s) => FORBIDDEN_SEGMENTS.has(s))}/ is not allowed: ${requested}`);
  if (FORBIDDEN_NAME.test(parts[parts.length - 1] || "")) throw new PathViolationError(`Writing secrets files is not allowed: ${requested}`);

  // Symlinks: the real location of the nearest existing ancestor must still be inside the real root.
  const realRoot = existsSync(rootAbs) ? realpathSync(rootAbs) : rootAbs;
  if (!inside(realRoot, realAncestor(target))) throw new PathViolationError(`Path resolves outside the app directory through a symlink: ${requested}`);

  return target;
}
