export type WorkspaceVisibilityIgnoreState = "ignored" | "not_ignored" | "unknown";

export interface WorkspaceVisibilityEntryObservation {
  /** Lexical repository-relative path, with `/` separators. */
  relativePath: string;
  ignoreState: WorkspaceVisibilityIgnoreState;
  /** Filesystem mtime in epoch milliseconds; unavailable metadata is represented by `undefined`. */
  mtimeMs?: number;
}

export interface WorkspaceVisibilityRootScratchPolicy {
  /** Exact names of permitted direct children of the repository root. */
  rootAllowlist: ReadonlySet<string>;
  /** Supplied by the caller from configured known scratch patterns; no defaults are inferred here. */
  isKnownScratchPath: (relativePath: string) => boolean;
  maxPathSamples: number;
}

export interface WorkspaceVisibilityPathFinding {
  relativePath: string;
  ageMs: number | null;
}

export interface WorkspaceVisibilityFindingSet {
  status: "observed" | "unknown";
  /** Number of confirmed findings, not an inventory count. */
  count: number;
  /** Number of input path observations considered for this classification. */
  observedCount: number;
  sample: WorkspaceVisibilityPathFinding[];
  omittedCount: number;
  reasonCodes: string[];
}

export interface WorkspaceVisibilityLocalOnlyAggregate {
  status: "observed" | "unknown";
  count: number;
  observedCount: number;
  reasonCodes: string[];
}

export interface WorkspaceVisibilityRootScratchResult {
  observedAt: string;
  root_stray: WorkspaceVisibilityFindingSet;
  scratch_residue: WorkspaceVisibilityFindingSet;
  local_only: WorkspaceVisibilityLocalOnlyAggregate;
}

interface MutableFindingSet {
  findings: WorkspaceVisibilityPathFinding[];
  reasons: Set<string>;
}

function normalizeRelativePath(path: string): string | undefined {
  // The caller supplies canonical slash-separated paths. Backslashes are not separators here:
  // they can be literal filename data on POSIX and must not change root/nested classification.
  const normalized = path;
  if (
    normalized.length === 0 ||
    normalized.startsWith("/") ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.includes("\0") ||
    normalized.split("/").some((part) => part.length === 0 || part === "." || part === "..")
  ) {
    return undefined;
  }
  return normalized;
}

function finishFindingSet(
  source: MutableFindingSet,
  observedCount: number,
  maxPathSamples: number,
): WorkspaceVisibilityFindingSet {
  source.findings.sort((left, right) =>
    left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0,
  );
  const sampleLimitValid = Number.isInteger(maxPathSamples) && maxPathSamples >= 0;
  const sample = sampleLimitValid ? source.findings.slice(0, maxPathSamples) : [];
  if (!sampleLimitValid) source.reasons.add("policy_invalid");
  return {
    status: source.reasons.size === 0 ? "observed" : "unknown",
    count: source.findings.length,
    observedCount,
    sample,
    omittedCount: source.findings.length - sample.length,
    reasonCodes: [...source.reasons].sort(),
  };
}

/**
 * Classify an already-observed lexical entry set. Filesystem traversal and Git ignore queries
 * belong to the collector; this pure API never reads paths or expands ignored directory contents.
 */
export function classifyWorkspaceRootScratch(input: {
  /** Collector invariant: at most one observation per canonical lexical relative path. */
  entries: readonly WorkspaceVisibilityEntryObservation[];
  now: Date;
  policy: WorkspaceVisibilityRootScratchPolicy;
}): WorkspaceVisibilityRootScratchResult {
  const rootStray: MutableFindingSet = { findings: [], reasons: new Set() };
  const scratchResidue: MutableFindingSet = { findings: [], reasons: new Set() };
  const localOnlyReasons = new Set<string>();
  const nowMs = input.now instanceof Date ? input.now.getTime() : Number.NaN;
  let localOnlyCount = 0;
  const observedCount = input.entries.length;
  const normalizedPaths = input.entries.map((entry) => normalizeRelativePath(entry.relativePath));
  const pathCounts = new Map<string, number>();
  for (const relativePath of normalizedPaths) {
    if (relativePath !== undefined) {
      pathCounts.set(relativePath, (pathCounts.get(relativePath) ?? 0) + 1);
    }
  }
  const duplicatePaths = new Set(
    [...pathCounts].filter(([, count]) => count > 1).map(([relativePath]) => relativePath),
  );
  const policyValid =
    input.policy !== undefined &&
    input.policy.rootAllowlist !== undefined &&
    typeof input.policy.rootAllowlist.has === "function" &&
    typeof input.policy.isKnownScratchPath === "function";

  if (!Number.isFinite(nowMs)) {
    rootStray.reasons.add("now_unavailable");
    scratchResidue.reasons.add("now_unavailable");
  }
  if (!policyValid) {
    rootStray.reasons.add("policy_invalid");
    scratchResidue.reasons.add("policy_invalid");
  }

  for (const [index, entry] of input.entries.entries()) {
    const relativePath = normalizedPaths[index];
    if (relativePath !== undefined && duplicatePaths.has(relativePath)) {
      rootStray.reasons.add("duplicate_path_observation");
      scratchResidue.reasons.add("duplicate_path_observation");
      localOnlyReasons.add("duplicate_path_observation");
      continue;
    }
    if (entry.ignoreState === "ignored") {
      localOnlyCount += 1;
      continue;
    }
    if (entry.ignoreState !== "not_ignored") {
      rootStray.reasons.add("ignore_status_unknown");
      scratchResidue.reasons.add("ignore_status_unknown");
      localOnlyReasons.add("ignore_status_unknown");
      continue;
    }

    if (relativePath === undefined) {
      rootStray.reasons.add("relative_path_invalid");
      scratchResidue.reasons.add("relative_path_invalid");
      continue;
    }
    if (!policyValid) continue;

    let knownScratch: boolean;
    try {
      knownScratch = input.policy.isKnownScratchPath(relativePath);
    } catch {
      rootStray.reasons.add("scratch_policy_unavailable");
      scratchResidue.reasons.add("scratch_policy_unavailable");
      continue;
    }

    const directRootEntry = !relativePath.includes("/");
    const rootStrayCandidate = directRootEntry && !input.policy.rootAllowlist.has(relativePath);
    if (!knownScratch && !rootStrayCandidate) continue;

    const ageMs =
      Number.isFinite(entry.mtimeMs) && Number.isFinite(nowMs)
        ? Math.max(0, nowMs - (entry.mtimeMs as number))
        : null;
    const finding = { relativePath, ageMs };
    if (knownScratch) {
      scratchResidue.findings.push(finding);
      if (ageMs === null) scratchResidue.reasons.add("mtime_unavailable");
    } else {
      rootStray.findings.push(finding);
      if (ageMs === null) rootStray.reasons.add("mtime_unavailable");
    }
  }

  const maxPathSamples = input.policy?.maxPathSamples ?? Number.NaN;
  const localOnlyStatus = localOnlyReasons.size === 0 ? "observed" : "unknown";
  return {
    observedAt: Number.isFinite(nowMs) ? input.now.toISOString() : "unknown",
    root_stray: finishFindingSet(rootStray, observedCount, maxPathSamples),
    scratch_residue: finishFindingSet(scratchResidue, observedCount, maxPathSamples),
    local_only: {
      status: localOnlyStatus,
      count: localOnlyCount,
      observedCount,
      reasonCodes: [...localOnlyReasons].sort(),
    },
  };
}
