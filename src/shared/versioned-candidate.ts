import { existsSync } from "node:fs";
import compare from "semver/functions/compare.js";

/** Native binary candidate with a source-specific extracted version (A-137 #6). */
export interface VersionedCandidate {
  path: string;
  version: string;
}

/**
 * Extract numeric semver core parts (`1.10.0-win32-x64` -> `[1, 10, 0]`).
 * Pre-release/build/platform suffixes are ignored; unparsable parts become 0.
 */
function parseVersion(version: string): number[] {
  const core = version.split(/[-+]/, 1)[0] ?? version;
  return core.split(".").map((part) => {
    const parsed = Number.parseInt(part, 10);
    return Number.isNaN(parsed) ? 0 : parsed;
  });
}

/** Compare numeric parts from `from` on; missing parts are 0, a shared `Infinity` ends the comparison at 0. */
function compareParts(left: number[], right: number[], from: number): number {
  const length = Math.max(left.length, right.length);
  for (let index = from; index < length; index++) {
    const l = left[index] ?? 0;
    const r = right[index] ?? 0;
    const diff = l - r;
    if (Number.isNaN(diff)) return 0;
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Numeric semver comparison; negative means `a` is older. Missing parts are 0.
 * The first three parts go through `semver.compare` when all are safe integers;
 * otherwise (and for 4th+ parts) the numeric comparison is used.
 */
export function compareLenientVersion(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  const core = (parts: number[]) => [0, 1, 2].map((index) => parts[index] ?? 0);
  const [leftCore, rightCore] = [core(left), core(right)];
  if (![...leftCore, ...rightCore].every(Number.isSafeInteger)) return compareParts(left, right, 0);
  return compare(leftCore.join("."), rightCore.join(".")) || compareParts(left, right, 3);
}

/**
 * Pick the semver-newest existing native binary (A-137 #6).
 * Lexicographic sort misorders `1.10.0` and `1.9.0`, and mixed-source paths
 * can otherwise dominate comparison. Equal versions keep the earlier source.
 */
export function newestVersioned(candidates: VersionedCandidate[]): string | null {
  const existing = candidates.filter((candidate) => existsSync(candidate.path));
  if (existing.length === 0) return null;
  let best = existing[0];
  for (const candidate of existing.slice(1)) {
    if (compareLenientVersion(candidate.version, best.version) > 0) best = candidate;
  }
  return best.path;
}
