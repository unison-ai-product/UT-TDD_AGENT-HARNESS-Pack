import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { LoadedTreeHashTable } from "./tree-hash-inputs.ts";
import { cleanGitEnvironment, failed, git } from "./tree-hash-support.ts";
import type { Outcome, TreeHashInput } from "./tree-hash-types.ts";

export interface CleanRun {
  root: string;
  checkoutPath: string;
  reportPath: string;
  emptyGitConfig: string;
  owned: true;
}
export interface CodemodExecution {
  expectedTree: string;
  generatedCommit: string;
  report: Record<string, unknown>;
  checkoutPath: string;
  checkoutExistedDuringRun: true;
  statusPorcelainEmpty: boolean;
}

function isChildPath(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel.length > 0 && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

export function createCleanRun(input: TreeHashInput, label: string): CleanRun {
  const parent = input.workRoot || join(input.repoDir, "..");
  const root = mkdtempSync(join(parent, `ut-tdd-tree-hash-${label}-`));
  const checkoutPath = join(root, "checkout");
  if (!isChildPath(root, checkoutPath) || existsSync(checkoutPath)) {
    rmSync(root, { recursive: true, force: true });
    throw new Error("owned checkout path validation failed");
  }
  const emptyGitConfig = join(root, "empty.gitconfig");
  writeFileSync(emptyGitConfig, "", "utf8");
  return {
    root,
    checkoutPath,
    reportPath: join(root, "codemod-report.json"),
    emptyGitConfig,
    owned: true,
  };
}

export function disposeCleanRun(run: CleanRun): void {
  if (run.owned && isChildPath(dirname(run.checkoutPath), run.checkoutPath))
    rmSync(run.root, { recursive: true, force: true });
}

export function checkoutPinnedCommit(input: TreeHashInput, run: CleanRun): void {
  const env = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: run.emptyGitConfig,
    GIT_ATTR_NOSYSTEM: "1",
  };
  git(
    input.repoDir,
    ["clone", "--shared", "--no-checkout", "--quiet", input.repoDir, run.checkoutPath],
    { env },
  );
  git(run.checkoutPath, ["checkout", "--quiet", "--detach", input.codemodCommit], { env });
  if (!input.testCodemodPort) {
    const originMain = git(input.repoDir, ["rev-parse", "--verify", "refs/remotes/origin/main"], {
      env,
    })
      .toString("ascii")
      .trim();
    git(run.checkoutPath, ["update-ref", "refs/remotes/origin/main", originMain], { env });
  }
}

export function readCheckoutStatus(checkoutPath: string): boolean {
  const status = git(checkoutPath, ["status", "--porcelain", "--untracked-files=all"])
    .toString("utf8")
    .trim();
  return status.length === 0;
}

export function runPinnedCodemod(
  input: TreeHashInput,
  table: LoadedTreeHashTable,
  run: CleanRun,
): CodemodExecution | Outcome {
  const script = join(run.checkoutPath, "scripts", "codemod-restructure.mjs");
  const args = [
    script,
    "--base-commit",
    input.baseCommit,
    "--move-table",
    table.path,
    "--move-table-sha256",
    table.sha256,
    "--codemod-commit",
    input.codemodCommit,
    "--report-file",
    run.reportPath,
  ];
  const env = {
    ...cleanGitEnvironment(),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: run.emptyGitConfig,
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "core.autocrlf",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "core.safecrlf",
    GIT_CONFIG_VALUE_1: "false",
    GIT_AUTHOR_NAME: "ut-tdd tree verification",
    GIT_AUTHOR_EMAIL: "ut-tdd-tree-verification@invalid",
    GIT_COMMITTER_NAME: "ut-tdd tree verification",
    GIT_COMMITTER_EMAIL: "ut-tdd-tree-verification@invalid",
  };
  const child = spawnSync(process.execPath, args, {
    cwd: run.checkoutPath,
    env,
    encoding: "utf8",
    windowsHide: true,
  });
  let report: Record<string, unknown>;
  try {
    report = JSON.parse(readFileSync(run.reportPath, "utf8")) as Record<string, unknown>;
  } catch {
    return failed("codemod_stopped", [
      child.error?.message ?? child.stderr ?? "codemod report unavailable",
    ]);
  }
  if (child.error || child.status !== 0) {
    const stopped = Array.isArray(report.stopped) ? report.stopped : [];
    const reason =
      stopped.length && stopped[0] && typeof stopped[0] === "object"
        ? String((stopped[0] as Record<string, unknown>).reason ?? "codemod_stopped")
        : `codemod_exit_${child.status ?? "unknown"}`;
    return {
      exit: child.status === 2 ? 2 : 4,
      classification: child.status === 2 ? "table_invalid" : "codemod_stopped",
      codemodClassification: reason,
      ok: false,
      missing: [],
    };
  }
  const generatedCommit = child.stdout.trim();
  try {
    const expectedTree = git(run.checkoutPath, ["rev-parse", `${generatedCommit}^{tree}`])
      .toString("ascii")
      .trim();
    const statusPorcelainEmpty = readCheckoutStatus(run.checkoutPath);
    return {
      expectedTree,
      generatedCommit,
      report,
      checkoutPath: run.checkoutPath,
      checkoutExistedDuringRun: true,
      statusPorcelainEmpty,
    };
  } catch (error) {
    return failed("codemod_stopped", [error instanceof Error ? error.message : "generated commit"]);
  }
}

export function introduceDirtyCheckoutProbe(run: CleanRun, mode: unknown): void {
  if (mode === "untracked-file")
    writeFileSync(join(run.checkoutPath, "untracked-tree-hash-probe"), "dirty\n");
}

export function cleanupOutcome(run: CleanRun): void {
  disposeCleanRun(run);
}
