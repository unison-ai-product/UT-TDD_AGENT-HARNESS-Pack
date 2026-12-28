/**
 * baseline を持つ gate の並行 PR 競合を merge 前に止める (Issue #1423)。
 * 契約: dev/docs/design/harness/L6-function-design/merge-gate-check-run-selection.md §6。
 * 純粋関数 `evaluateBaselineConflict` と、git を読む adapter `checkBaselineConflict` に分ける。
 */

import { execFileSync } from "node:child_process";
import { isHarnessSourceCheckout } from "../git/hooks-path.ts";
import { CODE_SIZE_BASELINE_PATH, classifyCodeFile } from "../lint/code-size.ts";
import { CODE_SIZE_SOURCE_ROOTS, checkCodeSize } from "../lint/code-size-inputs.ts";
import { classifyDoc } from "../lint/doc-split.ts";
import { checkDocSplit, DOC_SPLIT_BASELINE_PATH } from "../lint/doc-split-inputs.ts";
import { resolveVModelRoots, V_MODEL_ROOT_CANDIDATES } from "../shared/design-root.ts";
import { dualRootDirs, dualRootPlacements } from "../shared/dual-root-docs.ts";
import { toLogicalPath } from "../shared/logical-roots.ts";
import {
  type BaselinePreview,
  type BaselinePreviewFinding,
  type PreviewGate,
  recomputeBaselinePreview,
} from "./baseline-preview.ts";
import { emitMergeProgress, GIT_TIMEOUT_MS, rethrowGitTimeout } from "./pr-merge-progress.ts";

export interface BaselineGate {
  name: string;
  inScope: (path: string) => boolean;
  baselinePath: string;
  /** `check` が作業木から読む path (dir は末尾 `/`)。preview はこれだけを展開する。 */
  sparsePaths?: readonly string[];
  check?: (repoRoot: string) => {
    ok: boolean;
    findings: readonly BaselinePreviewFinding[];
  };
}

/**
 * baseline の展開範囲。導入先は論理名だけにする。本体は旧・新の両方と、本体の印の package.json を足す
 * (印が展開に無いと、preview の gate が移動先を見ない)。
 */
function baselineSparsePaths(path: string, harness: boolean): string[] {
  return harness ? [...dualRootPlacements(path), "package.json"] : [path];
}

/** repoRoot の gate。doc-split の対象は、同じ repoRoot から解決した root で判定する (consumer-doc-split.md §2、#2876)。 */
export function baselineGates(repoRoot: string): readonly Required<BaselineGate>[] {
  const roots = resolveVModelRoots(repoRoot);
  const harness = isHarnessSourceCheckout(repoRoot);
  return [
    {
      name: "doc-split",
      inScope: (path) => classifyDoc(path, roots) !== null,
      baselinePath: DOC_SPLIT_BASELINE_PATH,
      sparsePaths: [
        ...V_MODEL_ROOT_CANDIDATES.map((root) => `${root}/`),
        ...baselineSparsePaths(DOC_SPLIT_BASELINE_PATH, harness),
      ],
      check: checkDocSplit,
    },
    {
      name: "code-size",
      inScope: (path) => classifyCodeFile(toLogicalPath(path, harness)) !== null,
      baselinePath: CODE_SIZE_BASELINE_PATH,
      sparsePaths: [
        ...CODE_SIZE_SOURCE_ROOTS.map((root) => `${root}/`),
        // 本体は、移動先の tests も展開する。
        ...(harness ? [`${dualRootDirs("tests")[1]}/`] : []),
        ...baselineSparsePaths(CODE_SIZE_BASELINE_PATH, harness),
      ],
      check: checkCodeSize,
    },
  ];
}

export const BASELINE_GATES: readonly Required<BaselineGate>[] = baselineGates(process.cwd());

export interface BaselineConflict {
  gate: string;
  paths: string[];
}

/** §6.2: 共通 path、または baseline の変更と相手側の対象変更の組を競合とする。 */
export function evaluateBaselineConflict(
  prChanged: readonly string[],
  mainChanged: readonly string[],
  gates: readonly BaselineGate[] = BASELINE_GATES,
): { conflicts: BaselineConflict[] } {
  const conflicts: BaselineConflict[] = [];
  for (const gate of gates) {
    const inGate = (path: string): boolean => path === gate.baselinePath || gate.inScope(path);
    const p = prChanged.filter(inGate);
    const m = mainChanged.filter(inGate);
    const paths = new Set(p.filter((path) => m.includes(path)));
    if (p.includes(gate.baselinePath) && m.length > 0) for (const path of m) paths.add(path);
    if (m.includes(gate.baselinePath) && p.length > 0) for (const path of p) paths.add(path);
    if (paths.size > 0) conflicts.push({ gate: gate.name, paths: [...paths].sort() });
  }
  return { conflicts };
}

interface GitLimit {
  step: string;
  timeout?: number;
}

function git(repoRoot: string, args: readonly string[], limit: GitLimit): string {
  try {
    return execFileSync("git", ["-C", repoRoot, ...args], {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: limit.timeout ?? GIT_TIMEOUT_MS.local,
    }).trim();
  } catch (error) {
    return rethrowGitTimeout(error, limit.step);
  }
}

export interface BaselineConflictCheckResult {
  reason: string | null;
  preview: BaselinePreview | null;
}

export interface BaselineConflictOptions {
  gates?: readonly BaselineGate[];
  pr?: number;
}

function conflictReason(conflicts: readonly BaselineConflict[]): string {
  return `baseline_conflict:${conflicts.map((c) => `${c.gate}=${c.paths.join("|")}`).join(";")}`;
}

/** `git diff -M --name-status -z` の出力から、rename の旧 path と新 path を含む path 一覧を得る。 */
function changedPaths(repoRoot: string, from: string, to: string): string[] {
  let output: string;
  try {
    output = execFileSync("git", ["-C", repoRoot, "diff", "-M", "--name-status", "-z", from, to], {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_TIMEOUT_MS.local,
    });
  } catch (error) {
    return rethrowGitTimeout(error, "diff");
  }
  const tokens = output.split("\0").filter((token) => token !== "");
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; ) {
    const count = /^[RC]/.test(tokens[i]) ? 2 : 1;
    paths.push(...tokens.slice(i + 1, i + 1 + count));
    i += 1 + count;
  }
  return paths;
}

/**
 * deny の reason を返す。競合なしは null。
 * git の起動・fetch・merge-base・diff の失敗はすべて `baseline_conflict_unknown` で返す (L6 §6.2。競合なしにしない)。
 */
export function checkBaselineConflict(
  repoRoot: string,
  headSha: string,
  options: BaselineConflictOptions = {},
): string | null {
  return checkBaselineConflictWithPreview(repoRoot, headSha, options).reason;
}

/** Path-level conflicts are re-evaluated against the synthetic merge tree. */
export function checkBaselineConflictWithPreview(
  repoRoot: string,
  headSha: string,
  options: BaselineConflictOptions = {},
): BaselineConflictCheckResult {
  const { gates = baselineGates(repoRoot), pr = 0 } = options;
  try {
    emitMergeProgress("fetch", "origin/main");
    git(repoRoot, ["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], {
      step: "fetch",
      timeout: GIT_TIMEOUT_MS.fetch,
    });
    const mainSha = git(repoRoot, ["rev-parse", "origin/main^{commit}"], { step: "rev_parse" });
    const mergeBase = git(repoRoot, ["merge-base", headSha, mainSha], { step: "merge_base" });
    const { conflicts } = evaluateBaselineConflict(
      changedPaths(repoRoot, mergeBase, headSha),
      changedPaths(repoRoot, mergeBase, mainSha),
      gates,
    );
    if (conflicts.length === 0) return { reason: null, preview: null };

    const conflictingNames = new Set(conflicts.map((conflict) => conflict.gate));
    const previewGates: PreviewGate[] = [];
    for (const gate of gates) {
      if (!conflictingNames.has(gate.name)) continue;
      if (gate.check === undefined) {
        return { reason: "baseline_conflict_unknown:baseline_gate_check_missing", preview: null };
      }
      previewGates.push({ name: gate.name, check: gate.check, sparsePaths: gate.sparsePaths });
    }
    const recomputed = recomputeBaselinePreview({
      repoRoot,
      pr,
      mainSha,
      headSha,
      gates: previewGates,
    });
    if (recomputed.reason === "merge_tree_content_conflict") {
      return { reason: conflictReason(conflicts), preview: null };
    }
    return { reason: recomputed.reason, preview: recomputed.preview };
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
    return { reason: `baseline_conflict_unknown:${message}`, preview: null };
  }
}
