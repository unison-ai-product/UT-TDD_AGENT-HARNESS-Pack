import { runHookReadOnlyGit } from "../git/hook-read-only-git.ts";
import type { LintResult } from "../lint/lint-result.ts";
import { checkFilePlacement } from "../placement/placement-drift.ts";
import { resolvePlacementRegistryForRepo } from "../placement/placement-registry.ts";
import type { PlacementRegistryPort } from "../placement/placement-registry-port.ts";

const UNAVAILABLE: PlacementRegistryPort = {
  classify() {
    throw new Error("registry-unavailable");
  },
};

function trackedFiles(repoRoot: string): string[] {
  const out = runHookReadOnlyGit(["ls-files", "-z"], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  return out.split("\0").filter((p) => p.length > 0);
}

/** doctor の `file-placement` check (L6 placement-guard §3)。常に ok:true で fail-close にしない。 */
export function checkFilePlacementForRepo(repoRoot: string): LintResult {
  const registry = resolvePlacementRegistryForRepo(repoRoot);
  if (!registry) return checkFilePlacement({ trackedFiles: ["."], registry: UNAVAILABLE });
  try {
    return checkFilePlacement({ trackedFiles: trackedFiles(repoRoot), registry });
  } catch {
    return checkFilePlacement({ trackedFiles: ["."], registry: UNAVAILABLE });
  }
}
