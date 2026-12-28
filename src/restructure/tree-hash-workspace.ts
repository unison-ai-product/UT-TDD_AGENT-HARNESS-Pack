import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { singleLogicalRoot } from "../git/logical-root-placement.ts";
import {
  PinnedNodeDependencyError,
  writePinnedNodeDependencyBootstrap,
} from "./pinned-node-dependency-bootstrap.ts";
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

const RAW_CRLF_CANDIDATE =
  /^100(?:644|755) ([0-9a-f]{40}) (?:crlf|mixed|-text) text(?: eol=(?:lf|crlf))?\t(.+)$/su;

function gitBlobOid(bytes: Buffer): string {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

/**
 * 改行を変換する属性 (`text`) が付き、blob に CRLF がある通常 file から選ぶ。
 * `git diff` は file が index より前の秒に書かれると stat だけで「変更なし」とみなすため、使わない。
 * `text=auto` は index の blob に CRLF があれば git が変換しないので、対象にしない。
 */
function preserveRawCrLfBlobs(run: CleanRun, env: NodeJS.ProcessEnv): void {
  const format = "%(objectmode) %(objectname) %(eolinfo:index) %(eolattr)%x09%(path)";
  const entries = git(run.checkoutPath, ["ls-files", "-z", `--format=${format}`], { env })
    .toString("utf8")
    .split("\0");
  const overrides: string[] = [];
  for (const entry of entries) {
    const [, oid, path] = RAW_CRLF_CANDIDATE.exec(entry) ?? [];
    if (!oid || !path || /[\\*?[\]]/u.test(path)) continue;
    const workingBytes = readFileSync(join(run.checkoutPath, path));
    if (!workingBytes.includes("\r\n") || gitBlobOid(workingBytes) !== oid) continue;
    overrides.push(`/${path}`);
  }
  if (overrides.length > 0) {
    const rules = overrides
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
      .map((path) => `${JSON.stringify(path)} -text -eol`);
    const infoDir = join(run.checkoutPath, ".git", "info");
    mkdirSync(infoDir, { recursive: true });
    writeFileSync(join(infoDir, "attributes"), `${rules.join("\n")}\n`, "utf8");
  }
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
  if (input.trustedBase !== undefined) preserveRawCrLfBlobs(run, env);
  if (input.trustedBase !== undefined || !input.testCodemodPort) {
    const originMain = git(input.repoDir, ["rev-parse", "--verify", "refs/remotes/origin/main"], {
      env,
    })
      .toString("ascii")
      .trim();
    git(run.checkoutPath, ["update-ref", "refs/remotes/origin/main", originMain], { env });
  }
}

export function validateTrustedBaseInCheckout(
  input: TreeHashInput,
  checkoutPath: string,
): Outcome | undefined {
  const trustedBase = input.trustedBase;
  if (typeof trustedBase !== "string" || !/^[0-9a-f]{40}$/.test(trustedBase))
    return { exit: 2, classification: "trusted_base_invalid", ok: false, missing: ["trustedBase"] };
  if (input.codemodCommit !== trustedBase)
    return {
      exit: 2,
      classification: "trusted_base_invalid",
      ok: false,
      missing: ["codemodCommit"],
    };
  try {
    for (const commit of [trustedBase, input.baseCommit, input.codemodCommit, input.exactHead]) {
      if (git(checkoutPath, ["cat-file", "-t", commit]).toString("ascii").trim() !== "commit")
        throw new Error(`${commit} is not a commit object`);
    }
    git(checkoutPath, ["merge-base", "--is-ancestor", input.baseCommit, trustedBase]);
    const originMain = git(checkoutPath, ["rev-parse", "--verify", "refs/remotes/origin/main"])
      .toString("ascii")
      .trim();
    if (git(checkoutPath, ["cat-file", "-t", originMain]).toString("ascii").trim() !== "commit")
      throw new Error("refs/remotes/origin/main is not a commit object");
    git(checkoutPath, ["merge-base", "--is-ancestor", trustedBase, originMain]);
  } catch {
    return { exit: 2, classification: "trusted_base_invalid", ok: false, missing: ["trustedBase"] };
  }
  return undefined;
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
  const script = join(
    run.checkoutPath,
    singleLogicalRoot(run.checkoutPath, "scripts"),
    "codemod-restructure.mjs",
  );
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
  let dependencyBootstrap: string[];
  try {
    dependencyBootstrap = writePinnedNodeDependencyBootstrap({
      path: join(run.root, "pinned-node-dependencies.mjs"),
      lockfilePath: join(run.checkoutPath, "package-lock.json"),
    });
  } catch (error) {
    if (!(error instanceof PinnedNodeDependencyError))
      return {
        exit: 1,
        classification: "codemod_stopped",
        ok: false,
        missing: error instanceof Error ? error.message : String(error),
      };
    return failed("codemod_stopped", [
      `codemod dependency resolution stopped before execution: ${
        error instanceof Error ? error.message : String(error)
      }`,
    ]);
  }
  const child = spawnSync(process.execPath, [...dependencyBootstrap, ...args], {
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
  if (mode === "tracked-crlf-to-lf") {
    // 改行設定の override をかけた追跡 file の CRLF を LF に変え、override が改行だけの変更を隠さないことを試す。
    const attributes = join(run.checkoutPath, ".git", "info", "attributes");
    const first = existsSync(attributes) ? readFileSync(attributes, "utf8").split("\n", 1)[0] : "";
    const quoted = first ? /^(".*") -text -eol$/u.exec(first)?.[1] : undefined;
    if (!quoted) throw new Error("tracked-crlf-to-lf probe requires a CRLF override");
    const file = join(run.checkoutPath, (JSON.parse(quoted) as string).slice(1));
    writeFileSync(file, readFileSync(file).toString("latin1").replaceAll("\r\n", "\n"), "latin1");
  }
}

export function cleanupOutcome(run: CleanRun): void {
  disposeCleanRun(run);
}
