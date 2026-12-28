import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { detachLinksBeforeRemove } from "../runtime/safe-remove.ts";
import { emitMergeProgress, GIT_TIMEOUT_MS, rethrowGitTimeout } from "./pr-merge-progress.ts";

export interface BaselinePreviewFinding {
  path: string;
  kind: string;
  reason: string;
}

export interface BaselinePreviewGateResult {
  name: string;
  ok: boolean;
  findings: BaselinePreviewFinding[];
}

export interface BaselinePreview {
  mainSha: string;
  headSha: string;
  treeSha: string;
  commitSha: string;
  gates: BaselinePreviewGateResult[];
  cleanup?: "failed";
  cleanupReason?: string;
}

export interface PreviewGate {
  name: string;
  /**
   * gate が読む repo 相対 path (ディレクトリは末尾 `/`)。全 gate が宣言したときだけ、
   * preview はその和集合だけを展開する (sparse)。1 つでも未宣言なら全展開に倒す。
   * 宣言外の path は作業木に無いので、読む gate は読めない入力として fail-close する。
   */
  sparsePaths?: readonly string[];
  check: (repoRoot: string) => {
    ok: boolean;
    findings: readonly BaselinePreviewFinding[];
  };
}

export interface BaselinePreviewResult {
  preview: BaselinePreview | null;
  reason: string | null;
}

/** timeout を超えた呼び出しは `git_timeout:<step>` で投げる (Issue #2191)。 */
function git(
  repoRoot: string,
  args: readonly string[],
  limit: { step: string; timeout?: number } = { step: "git" },
): string {
  try {
    return execFileSync("git", ["-C", repoRoot, ...args], {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
      timeout: limit.timeout ?? GIT_TIMEOUT_MS.local,
    });
  } catch (error) {
    return rethrowGitTimeout(error, limit.step);
  }
}

function gitFailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
  return message || "git_command_failed";
}

function errorStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("status" in error)) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : undefined;
}

function requireMergeTreeSupport(repoRoot: string): void {
  const version = git(repoRoot, ["--version"]).trim();
  const match = /^git version (\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) throw new Error("git_version_unrecognized");
  const [, majorText, minorText] = match;
  const major = Number(majorText);
  const minor = Number(minorText);
  if (major < 2 || (major === 2 && minor < 38)) {
    throw new Error("merge_tree_write_tree_unsupported");
  }
}

class PreviewSetupError extends Error {
  readonly reason: "preview_parent_unresolved" | "preview_dir_create_failed";

  constructor(reason: "preview_parent_unresolved" | "preview_dir_create_failed", cause: unknown) {
    super(gitFailureReason(cause));
    this.reason = reason;
    this.name = "PreviewSetupError";
  }
}

function previewParent(repoRoot: string): string {
  try {
    const topLevel = git(repoRoot, ["rev-parse", "--show-toplevel"]).trim();
    if (!topLevel) throw new Error("repository_root_empty");
    const realRoot = realpathSync.native(topLevel);
    const parent = dirname(realRoot);
    if (parent === realRoot) throw new Error("repository_root_is_filesystem_root");
    return parent;
  } catch (error) {
    throw new PreviewSetupError("preview_parent_unresolved", error);
  }
}

function ownedPreviewPath(repoRoot: string, pr: number): string {
  const parent = previewParent(repoRoot);
  try {
    return mkdtempSync(join(parent, `ut-tdd-baseline-preview-${pr}-`));
  } catch (error) {
    throw new PreviewSetupError("preview_dir_create_failed", error);
  }
}

function isRegisteredWorktree(repoRoot: string, previewPath: string): boolean {
  const expected = resolve(previewPath).toLowerCase();
  return git(repoRoot, ["worktree", "list", "--porcelain"])
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .some((line) => resolve(line.slice("worktree ".length)).toLowerCase() === expected);
}

const SPARSE_UNSAFE = /[*?[\]!#\\\s]/;

/** 全 gate が sparsePaths を宣言していれば、その和集合の sparse-checkout パターンを返す。 */
export function previewSparsePatterns(gates: readonly PreviewGate[]): string[] | null {
  if (gates.length === 0 || gates.some((gate) => gate.sparsePaths === undefined)) return null;
  const patterns = new Set<string>();
  for (const gate of gates) {
    for (const path of gate.sparsePaths ?? []) {
      if (path === "" || path.startsWith("/") || SPARSE_UNSAFE.test(path)) {
        throw new Error("preview_sparse_path_invalid");
      }
      patterns.add(`/${path}`);
    }
  }
  return [...patterns].sort();
}

/** 合成 commit を previewPath へ展開する。sparse なら gate が読む path だけを作業木に出す。 */
function checkoutPreview(input: {
  repoRoot: string;
  previewPath: string;
  commitSha: string;
  patterns: readonly string[] | null;
  onRegistered: () => void;
}): void {
  const { repoRoot, previewPath, commitSha, patterns, onRegistered } = input;
  const addArgs = ["worktree", "add", "-q", "--detach"];
  const limit = { step: "worktree_add", timeout: GIT_TIMEOUT_MS.worktreeAdd };
  if (patterns === null) {
    git(repoRoot, [...addArgs, previewPath, commitSha], limit);
    onRegistered();
    return;
  }
  git(repoRoot, [...addArgs, "--no-checkout", previewPath, commitSha], limit);
  onRegistered();
  // config を書き換えず、この worktree 専用の info/sparse-checkout と -c だけで絞る。
  const listed = git(previewPath, ["rev-parse", "--git-path", "info/sparse-checkout"]).trim();
  const file = resolve(previewPath, listed);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${patterns.join("\n")}\n`, "utf8");
  git(
    previewPath,
    ["-c", "core.sparseCheckout=true", "-c", "core.sparseCheckoutCone=false", "checkout", "-q"],
    { step: "preview_checkout", timeout: GIT_TIMEOUT_MS.local },
  );
}

function normalizeFindings(value: unknown): BaselinePreviewFinding[] {
  if (!Array.isArray(value)) throw new Error("baseline_gate_findings_invalid");
  return value.map((finding) => {
    if (
      typeof finding !== "object" ||
      finding === null ||
      typeof (finding as BaselinePreviewFinding).path !== "string" ||
      typeof (finding as BaselinePreviewFinding).kind !== "string" ||
      typeof (finding as BaselinePreviewFinding).reason !== "string"
    ) {
      throw new Error("baseline_gate_finding_invalid");
    }
    const { path, kind, reason } = finding as BaselinePreviewFinding;
    return { path, kind, reason };
  });
}

function evaluatePreviewGates(
  previewPath: string,
  gates: readonly PreviewGate[],
  preview: BaselinePreview,
): string | null {
  let firstFindingReason: string | null = null;
  for (const gate of gates) {
    const checked = gate.check(previewPath);
    const findings = normalizeFindings(checked.findings);
    const ok = checked.ok === true && findings.length === 0;
    preview.gates.push({ name: gate.name, ok, findings });
    if (!ok && firstFindingReason === null) {
      const findingKind = findings[0]?.kind ?? "gate-check-failed";
      firstFindingReason = `baseline_conflict_recomputed:${gate.name}=${findingKind}`;
    }
  }
  return firstFindingReason;
}

export interface CleanupPreviewWorktreeOptions {
  initiallyRegistered: boolean;
  detach?: (path: string) => void;
}

export function cleanupPreviewWorktree(
  repoRoot: string,
  previewPath: string,
  options: CleanupPreviewWorktreeOptions,
): string[] {
  const detach = options.detach ?? detachLinksBeforeRemove;
  const failures: string[] = [];
  let pathExists = false;
  let registered = options.initiallyRegistered;
  try {
    pathExists = existsSync(previewPath);
  } catch (error) {
    failures.push(`directory_inspect:${gitFailureReason(error)}`);
  }
  if (!registered && pathExists) {
    try {
      registered = isRegisteredWorktree(repoRoot, previewPath);
    } catch (error) {
      failures.push(`worktree_registration_check:${gitFailureReason(error)}`);
      // The add may have registered this exact path before failing.
      registered = true;
    }
  }
  // #661: 再帰削除がリンク (node_modules junction 等) を辿らないよう、先にリンクを外す。
  // 外せないときは破壊的な削除 (remove / rmSync) だけを止め、prune は L6 §6(6) どおり試みる。
  let safeToDelete = true;
  try {
    detach(previewPath);
  } catch (error) {
    safeToDelete = false;
    failures.push(`link_detach:${gitFailureReason(error)}`);
  }
  if (safeToDelete) {
    try {
      git(repoRoot, ["worktree", "remove", "--force", previewPath], {
        step: "worktree_remove",
        timeout: GIT_TIMEOUT_MS.worktreeRemove,
      });
    } catch (error) {
      // A failed add can leave an owned directory that was never registered.
      // In that case remove reports the expected absence; directory removal
      // and prune still run below.
      if (registered) failures.push(`worktree_remove:${gitFailureReason(error)}`);
    }
    try {
      if (existsSync(previewPath)) detach(previewPath);
      if (existsSync(previewPath)) rmSync(previewPath, { recursive: true, force: true });
    } catch (error) {
      failures.push(`directory_remove:${gitFailureReason(error)}`);
    }
  }
  try {
    git(repoRoot, ["worktree", "prune"]);
  } catch (error) {
    failures.push(`worktree_prune:${gitFailureReason(error)}`);
  }
  return failures;
}

interface BaselinePreviewState {
  previewPath: string | null;
  registered: boolean;
  candidatePreview: BaselinePreview | null;
}

function calculateBaselinePreview(
  input: {
    repoRoot: string;
    pr: number;
    mainSha: string;
    headSha: string;
    gates: readonly PreviewGate[];
  },
  state: BaselinePreviewState,
): BaselinePreviewResult {
  try {
    requireMergeTreeSupport(input.repoRoot);
    let treeSha: string;
    try {
      const output = git(
        input.repoRoot,
        ["merge-tree", "--write-tree", input.mainSha, input.headSha],
        { step: "merge_tree", timeout: GIT_TIMEOUT_MS.mergeTree },
      );
      treeSha = output.split(/\r?\n/)[0]?.trim() ?? "";
    } catch (error) {
      // merge-tree exits 1 for a content conflict. Path-level conflict reporting
      // remains owned by the caller, so no conflict is treated as a clean tree.
      if (errorStatus(error) === 1) {
        return { preview: null, reason: "merge_tree_content_conflict" };
      }
      throw error;
    }
    if (!/^[0-9a-f]{40,64}$/i.test(treeSha)) {
      throw new Error("merge_tree_output_invalid");
    }

    const commitSha = git(
      input.repoRoot,
      [
        "-c",
        "user.name=UT-TDD baseline preview",
        "-c",
        "user.email=ut-tdd-baseline-preview@example.invalid",
        "commit-tree",
        treeSha,
        "-p",
        input.mainSha,
        "-p",
        input.headSha,
        "-m",
        "UT-TDD baseline preview",
      ],
      { step: "commit_tree", timeout: GIT_TIMEOUT_MS.commitTree },
    ).trim();
    if (!/^[0-9a-f]{40,64}$/i.test(commitSha)) {
      throw new Error("preview_commit_invalid");
    }

    const preview: BaselinePreview = {
      mainSha: input.mainSha,
      headSha: input.headSha,
      treeSha,
      commitSha,
      gates: [],
    };
    state.candidatePreview = preview;
    state.previewPath = ownedPreviewPath(input.repoRoot, input.pr);
    emitMergeProgress("preview-checkout", state.previewPath);
    checkoutPreview({
      repoRoot: input.repoRoot,
      previewPath: state.previewPath,
      commitSha,
      patterns: previewSparsePatterns(input.gates),
      onRegistered: () => {
        state.registered = true;
      },
    });
    emitMergeProgress("gate-check", input.gates.map((gate) => gate.name).join(","));
    return { preview, reason: evaluatePreviewGates(state.previewPath, input.gates, preview) };
  } catch (error) {
    const reason =
      error instanceof PreviewSetupError
        ? `baseline_conflict_unknown:${error.reason}`
        : `baseline_conflict_unknown:${gitFailureReason(error)}`;
    return { preview: state.candidatePreview, reason };
  }
}

function cleanupBaselinePreview(
  repoRoot: string,
  state: BaselinePreviewState,
  result: BaselinePreviewResult,
): BaselinePreviewResult {
  if (state.previewPath === null) return result;

  const cleanupFailures = cleanupPreviewWorktree(repoRoot, state.previewPath, {
    initiallyRegistered: state.registered,
  });
  if (cleanupFailures.length === 0) return result;

  const cleanupReason = cleanupFailures.join("; ");
  try {
    process.stderr.write(`baseline preview cleanup failed: ${cleanupReason}\n`);
  } catch {
    // Diagnostics must not change the already calculated gate decision.
  }
  if (result.preview === null) return result;
  return {
    ...result,
    preview: { ...result.preview, cleanup: "failed", cleanupReason },
  };
}

/** Recompute only the conflicting gates against a temporary merge tree. */
export function recomputeBaselinePreview(input: {
  repoRoot: string;
  pr: number;
  mainSha: string;
  headSha: string;
  gates: readonly PreviewGate[];
}): BaselinePreviewResult {
  const state: BaselinePreviewState = {
    previewPath: null,
    registered: false,
    candidatePreview: null,
  };
  let result: BaselinePreviewResult = { preview: null, reason: null };
  try {
    result = calculateBaselinePreview(input, state);
  } catch (error) {
    result = {
      preview: state.candidatePreview,
      reason: `baseline_conflict_unknown:${gitFailureReason(error)}`,
    };
  } finally {
    result = cleanupBaselinePreview(input.repoRoot, state, result);
  }
  return result;
}
