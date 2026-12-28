import {
  evaluateRestructureMove,
  type RestructureCodemodPort,
  type RestructureMovePin,
  type RestructureResult,
} from "./design-protection-restructure-move.ts";

export {
  allowedRestructurePins,
  parseLiteralRestructurePin,
} from "./design-protection-restructure-inputs.ts";
export { restructureProtectedRegion } from "./design-protection-restructure-move.ts";

import { LEGACY_SCRIPT_ROOT } from "../git/logical-root-placement.ts";
import { dualRootDirs } from "../shared/dual-root-docs.ts";
import {
  checkDesignFreezeOwnerGate,
  type DesignFreezeOwnerGateResult,
} from "./design-freeze-owner.ts";
import { evaluateRetirement, type RetirementResult } from "./design-protection-retirement.ts";

import {
  type GitChange,
  type GitCommandPort,
  GitDiffAdapterError,
  parseNameStatusEntries,
  resolveCommit,
  splitNul,
  validateCommitRef,
} from "./git-diff.ts";

export type {
  RestructureCodemodPort,
  RestructureMovePin,
  RestructureResult,
} from "./design-protection-restructure-move.ts";
export const RESTRUCTURE_MOVE_PIN: RestructureMovePin | null = {
  moveTablePath:
    "docs/governance/candidates/v4-roadmap/migration/issue2234-move-table-production-r5.json",
  moveTableSha256: "da47a5bf04338880ffa4613ddbfc9d3954277e6be954b835368aa9bd2770d19c",
  handEditsPath:
    "docs/governance/candidates/v4-roadmap/migration/issue2868-move-hand-edits-production-r5.json",
  handEditsSha256: "99d7a7c02741bb9d071805568c04fe604eba3654ccc7ed612f4b962862cb3829",
  codemodEntryPath: "scripts/codemod-restructure-internal.mjs",
  resolutionsSha256: "eed10d06c7a0ffaab71cb6094a5a55c9bd660c3015457a3ad62d94565eff5672",
};
export const IMPLEMENTATION_PATH_PREFIXES = ["src/", `${LEGACY_SCRIPT_ROOT}/`] as const;
export const PROTECTED_PATH_PREFIXES = ["docs/design/", "docs/test-design/"] as const;
const STANDARD_PROTECTED_PATH_PREFIXES = PROTECTED_PATH_PREFIXES.flatMap((prefix) =>
  dualRootDirs(prefix.replace(/\/$/, "")).map((root) => `${root.replace(/\/$/, "")}/`),
);

// 再編移動前後の implementation script areas は常に両方見る。公開 contract の旧 root prefix は維持する。
const STANDARD_IMPLEMENTATION_PATH_PREFIXES = [
  ...new Set([
    ...IMPLEMENTATION_PATH_PREFIXES,
    ...dualRootDirs(LEGACY_SCRIPT_ROOT).map((root) => `${root}/`),
  ]),
];

type Classification = "implementation" | "non-implementation";

interface DesignProtectionViolation {
  code:
    | "protected-modified"
    | "protected-deleted"
    | "protected-renamed"
    | "implementation-moved-out";
  path: string;
  from?: string;
}

export interface DesignProtectionResult {
  ok: boolean;
  classification: Classification | "restructure-move" | "unknown";
  implementationPaths: string[];
  violations: DesignProtectionViolation[];
  error?: { code: string; detail: string };
  restructure?: RestructureResult;
  retirement?: RetirementResult;
}

interface DesignProtectionPaths {
  implementation: readonly string[];
  protected: readonly string[];
}

export function resolveMergeBase(
  git: GitCommandPort,
  baseCommit: string,
  headCommit: string,
): string {
  const output = new TextDecoder().decode(
    git.run(["merge-base", "--end-of-options", baseCommit, headCommit]),
  );
  const mergeBase = output.trim();
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(mergeBase))
    throw new GitDiffAdapterError("git-command-failed", "git merge-base returned no commit");
  return mergeBase;
}

export function readDesignProtectionChanges(
  git: GitCommandPort,
  baseRef: string,
  headRef: string,
): GitChange[] {
  validateCommitRef(baseRef);
  validateCommitRef(headRef);
  const baseCommit = resolveCommit(git, baseRef);
  const headCommit = resolveCommit(git, headRef);
  // 二点差分 (base..head) は枝を切った後に base 側が変えた保護対象を枝の変更と誤認する。
  // CI の `<merge commit>^1` と等価な merge-base を基点にする。無ければ git が失敗し fail-close。
  const mergeBase = resolveMergeBase(git, baseCommit, headCommit);
  return parseNameStatusEntries(
    splitNul(git.run(["diff", "--name-status", "-z", "--find-renames", mergeBase, headCommit])),
  );
}

export function classifyPullRequestChanges(
  changes: readonly GitChange[],
  paths: DesignProtectionPaths = {
    implementation: STANDARD_IMPLEMENTATION_PATH_PREFIXES,
    protected: STANDARD_PROTECTED_PATH_PREFIXES,
  },
): Classification {
  return changes.some((change) =>
    pathsForChange(change).some((path) => hasPrefix(path, paths.implementation)),
  )
    ? "implementation"
    : "non-implementation";
}

export function checkDesignProtection(input: {
  baseRef: string;
  headRef: string;
  git: GitCommandPort;
  paths?: DesignProtectionPaths;
  pin?: RestructureMovePin | null;
  codemod?: RestructureCodemodPort;
}): DesignProtectionResult {
  const paths = input.paths ?? {
    implementation: STANDARD_IMPLEMENTATION_PATH_PREFIXES,
    protected: STANDARD_PROTECTED_PATH_PREFIXES,
  };
  let changes: GitChange[];
  try {
    changes = readDesignProtectionChanges(input.git, input.baseRef, input.headRef);
  } catch (error) {
    if (!(error instanceof GitDiffAdapterError)) throw error;
    return {
      ok: false,
      classification: "unknown",
      implementationPaths: [],
      violations: [],
      error: { code: error.code, detail: error.message },
    };
  }

  const classification = classifyPullRequestChanges(changes, paths);
  const implementationPaths = [
    ...new Set(
      changes.flatMap(pathsForChange).filter((path) => hasPrefix(path, paths.implementation)),
    ),
  ]
    .sort((left, right) => left.localeCompare(right))
    .slice(0, 5);
  const violations: DesignProtectionViolation[] = [];

  if (classification === "implementation") {
    for (const change of changes) {
      if (change.kind === "renamed") {
        if (hasPrefix(change.from, paths.protected)) {
          violations.push({ code: "protected-renamed", from: change.from, path: change.path });
        } else if (
          hasPrefix(change.from, paths.implementation) &&
          !hasPrefix(change.path, paths.implementation)
        ) {
          violations.push({
            code: "implementation-moved-out",
            from: change.from,
            path: change.path,
          });
        }
      } else if (change.kind === "modified" && hasPrefix(change.path, paths.protected)) {
        violations.push({ code: "protected-modified", path: change.path });
      } else if (change.kind === "deleted" && hasPrefix(change.path, paths.protected)) {
        violations.push({ code: "protected-deleted", path: change.path });
      }
    }
  }

  violations.sort((left, right) => left.path.localeCompare(right.path));
  const result: DesignProtectionResult = {
    ok: violations.length === 0,
    classification,
    implementationPaths,
    violations,
    restructure: { evaluated: false, reasons: [] },
  };
  if (classification !== "implementation" || violations.length === 0) return result;
  const retirement = evaluateRetirement({
    git: input.git,
    mergeBase: resolveMergeBase(
      input.git,
      resolveCommit(input.git, input.baseRef),
      resolveCommit(input.git, input.headRef),
    ),
    headCommit: resolveCommit(input.git, input.headRef),
    changes,
    violations,
    protectedPrefixes: paths.protected,
  });
  if (retirement) {
    result.retirement = retirement.result;
    if (retirement.ok) return { ...result, ok: true, violations: [] };
  }
  const pin = input.pin === undefined ? RESTRUCTURE_MOVE_PIN : input.pin;
  if (pin === null) return result;
  const restructure = evaluateRestructureMove({
    git: input.git,
    baseRef: input.baseRef,
    headRef: input.headRef,
    // 再編移動の検証は、移動後の判定 path を移動表から導く。implementation script areas の判定はここで加えない。
    paths: input.paths ?? {
      implementation: IMPLEMENTATION_PATH_PREFIXES,
      protected: STANDARD_PROTECTED_PATH_PREFIXES,
    },
    pin,
    violations,
    codemod: input.codemod,
  });
  result.restructure = restructure.result;
  if (restructure.ok) {
    result.ok = true;
    result.classification = "restructure-move";
    result.violations = [];
  }
  return result;
}

export function runDesignProtectionCommand(
  argv: readonly string[],
  deps: {
    git: GitCommandPort;
    write: (line: string) => void;
    pin?: RestructureMovePin | null;
    codemod?: RestructureCodemodPort;
    /** freeze owner gate の注入点。未指定なら検査しない (CLI 入口が実 gate を渡す)。 */
    freezeOwnerGate?: typeof checkDesignFreezeOwnerGate;
  },
): number {
  let baseRef: string | undefined;
  let headRef: string | undefined;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--base") baseRef = argv[++index];
    else if (argument === "--head") headRef = argv[++index];
    else if (argument === "--json") json = true;
    else throw new Error(`unknown design-protection argument: ${argument}`);
  }
  if (baseRef === undefined || headRef === undefined)
    throw new Error("design-protection requires --base and --head");

  const result = checkDesignProtection({
    baseRef,
    headRef,
    git: deps.git,
    pin: deps.pin,
    codemod: deps.codemod,
  });
  const freezeOwner: DesignFreezeOwnerGateResult = deps.freezeOwnerGate
    ? deps.freezeOwnerGate({ baseRef, headRef, git: deps.git })
    : { ok: true, findings: [] };
  const ok = result.ok && freezeOwner.ok;
  if (json) {
    deps.write(JSON.stringify({ ...result, ok, freezeOwner }, null, 2));
  } else if (ok) {
    deps.write(
      result.classification === "restructure-move"
        ? "design-protection: PASS (restructure-move)"
        : result.retirement?.evaluated
          ? "design-protection: PASS (retirement)"
          : "design-protection: PASS",
    );
    if (result.restructure?.evaluated) {
      deps.write(
        `  move table sha256 ${result.restructure.moveTableSha256}; expected tree ${result.restructure.expectedTree}`,
      );
    }
  } else {
    deps.write("design-protection: BLOCK");
    if (result.error) deps.write(`  [${result.error.code}] ${result.error.detail}`);
    for (const violation of result.violations) {
      deps.write(`  [${violation.code}] ${violation.path}`);
    }
    for (const reason of [
      ...(result.restructure?.reasons ?? []),
      ...(result.retirement?.reasons ?? []),
    ]) {
      deps.write(
        `  [${reason.code}]${reason.path ? ` ${reason.path}` : ""}${reason.detail ? `: ${reason.detail}` : ""}`,
      );
    }
    if (result.violations.length > 0) deps.write("  設計書の変更は別 PR に分割してください。");
    if (freezeOwner.error) deps.write(`  [${freezeOwner.error.code}] ${freezeOwner.error.detail}`);
    for (const finding of freezeOwner.findings) {
      deps.write(`  [${finding.code}] ${finding.path}`);
    }
  }
  return ok ? 0 : 1;
}

/** CLI 入口用: 実 freeze owner gate を常に組み込んだ design-protection 実行。 */
export function runDesignProtectionCommandWithFreezeGate(
  argv: readonly string[],
  deps: Omit<Parameters<typeof runDesignProtectionCommand>[1], "freezeOwnerGate">,
): number {
  return runDesignProtectionCommand(argv, {
    freezeOwnerGate: checkDesignFreezeOwnerGate,
    ...deps,
  });
}

function pathsForChange(change: GitChange): string[] {
  return change.kind === "renamed" ? [change.from, change.path] : [change.path];
}

function hasPrefix(path: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => path.startsWith(prefix));
}
