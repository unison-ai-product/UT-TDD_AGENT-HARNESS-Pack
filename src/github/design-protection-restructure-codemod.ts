import { Buffer } from "node:buffer";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PinnedNodeDependencyError,
  writePinnedNodeDependencyBootstrap,
} from "../restructure/pinned-node-dependency-bootstrap.ts";
import { dualRootDirs } from "../shared/dual-root-docs.ts";
import { movesBaseCommit, readBlob, readTree } from "./design-protection-restructure-inputs.ts";
import type { RestructureCodemodPort } from "./design-protection-restructure-move.ts";
import { decodeUtf8, type GitCommandPort, SystemGitCommandPort } from "./git-diff.ts";
import { runRestructureCodemodNode } from "./restructure-codemod-node.ts";

export function createSystemCodemodPort(git: GitCommandPort): RestructureCodemodPort {
  const repoRoot = decodeUtf8(git.run(["rev-parse", "--show-toplevel"])).trim();
  return {
    buildExpectedTree: (request) => runIsolatedCodemod({ git, repoRoot, request }),
  };
}

/** This port is only for a disposable tree-hash verifier checkout. */
export function createTreeHashVerifierCodemodPort(git: GitCommandPort): RestructureCodemodPort {
  const repoRoot = decodeUtf8(git.run(["rev-parse", "--show-toplevel"])).trim();
  return {
    buildExpectedTree: (request) =>
      runIsolatedCodemod({ git, repoRoot, request, transferTreesToVerifier: true }),
  };
}

const OVERLAY_PATHS = [
  "docs/design/harness/L4-basic-design/repository-placement.md",
  "docs/design/harness/L6-function-design/design-protection-restructure-move.md",
  "src/github/design-protection.ts",
] as const;

/**
 * pin の入口は移動前の tree の path で、gate は移動 PR の merge 結果 (移動後の code) で動く。
 * 再編の変換で定数が片方の配置だけになると、正しい pin を拒む。どちらの配置の名前でも同じ判定にする。
 */
export function codemodEntryKind(path: string): "internal" | "other" | "rejected" {
  const root = dualRootDirs("scripts").find((dir) => path.startsWith(`${dir}/`));
  if (root === undefined) return "rejected";
  const name = path.slice(root.length + 1);
  if (name === "codemod-restructure.mjs") return "rejected";
  return name === "codemod-restructure-internal.mjs" ? "internal" : "other";
}

interface TempGitCommand {
  repo: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  timeout: number;
  input?: Buffer;
}

function runIsolatedCodemod({
  git,
  repoRoot,
  request,
  transferTreesToVerifier = false,
}: {
  git: GitCommandPort;
  repoRoot: string;
  request: Parameters<RestructureCodemodPort["buildExpectedTree"]>[0];
  transferTreesToVerifier?: boolean;
}): ReturnType<RestructureCodemodPort["buildExpectedTree"]> {
  const tempRoot = mkdtempSync(join(tmpdir(), "ut-tdd-dprot-restructure-"));
  const repo = join(tempRoot, "repo");
  const reportFile = join(tempRoot, "codemod-report.json");
  const globalConfig = join(tempRoot, "empty.gitconfig");
  writeFileSync(globalConfig, "", "utf8");
  const env = cleanGitEnvironment({
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
  });
  try {
    if (!validOverlayRequest(request))
      return fail(2, "effective tree overlay is not the closed contract list");
    initializeTempRepo({ repo, repoRoot, commit: request.codemodCommit, env });
    const inputs = readTrustedInputs(git, repo, request);
    if (!inputs.ok) return inputs;
    const effectiveTreeOid = makeEffectiveTree({
      repo,
      tempRoot,
      baseCommit: inputs.baseCommit,
      overlay: request.effectiveTree,
      env,
    });
    if (!effectiveTreeOid) return fail(1, "could not write effective tree");
    const dependencyBootstrap =
      codemodEntryKind(request.codemodEntryPath) === "internal"
        ? writePinnedNodeDependencyBootstrap({
            path: join(tempRoot, "pinned-node-dependencies.mjs"),
            lockfilePath: join(repo, "package-lock.json"),
          })
        : [];
    const generated = invokeInternalEntry({
      repo,
      reportFile,
      baseCommit: inputs.baseCommit,
      request,
      effectiveTreeOid,
      dependencyBootstrap,
      env,
    });
    if (transferTreesToVerifier && generated.ok) {
      if (!generated.effectiveTreeOid)
        return fail(1, "codemod did not return the effective tree oid");
      importVerifierTrees({
        repoRoot,
        repo,
        trustedBase: request.codemodCommit,
        treeOids: [generated.treeOid, generated.effectiveTreeOid],
        env,
      });
    }
    return generated;
  } catch (error) {
    if (error instanceof PinnedNodeDependencyError)
      return fail(
        2,
        `codemod dependency resolution stopped before execution: ${errorMessage(error)}`,
      );
    return fail(1, errorMessage(error));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

function importVerifierTrees({
  repoRoot,
  repo,
  trustedBase,
  treeOids,
  env,
}: {
  repoRoot: string;
  repo: string;
  trustedBase: string;
  treeOids: readonly [string, string];
  env: NodeJS.ProcessEnv;
}): void {
  if (!/^[0-9a-f]{40}$/.test(trustedBase) || treeOids.some((oid) => !/^[0-9a-f]{40}$/.test(oid)))
    throw new Error("invalid object id for verifier tree transfer");
  const revisionInput = Buffer.from(`${treeOids[0]}\n${treeOids[1]}\n^${trustedBase}\n`, "ascii");
  const pack = runTempGit({
    repo,
    args: ["pack-objects", "--stdout", "--revs"],
    env,
    timeout: 60_000,
    input: revisionInput,
  });
  if (pack.length === 0) throw new Error("git pack-objects returned an empty pack");
  new SystemGitCommandPort(repoRoot).run(["index-pack", "--stdin"], {
    env,
    input: pack,
    timeout: 60_000,
  });
}

function validOverlayRequest(
  request: Parameters<RestructureCodemodPort["buildExpectedTree"]>[0],
): boolean {
  return (
    request.effectiveTree.length === OVERLAY_PATHS.length &&
    request.effectiveTree.every(
      (entry, index) =>
        entry.path === OVERLAY_PATHS[index] &&
        /^(?:100644|100755)$/.test(entry.mode) &&
        /^[0-9a-f]{40}$/.test(entry.oid),
    )
  );
}

function initializeTempRepo({
  repo,
  repoRoot,
  commit,
  env,
}: {
  repo: string;
  repoRoot: string;
  commit: string;
  env: NodeJS.ProcessEnv;
}): void {
  new SystemGitCommandPort(repoRoot).run(["init", "--quiet", repo], { env, timeout: 30_000 });
  runTempGit({
    repo,
    args: ["fetch", "--quiet", "--no-tags", repoRoot, commit],
    env,
    timeout: 60_000,
  });
  runTempGit({ repo, args: ["checkout", "--quiet", "--detach", commit], env, timeout: 30_000 });
  runTempGit({
    repo,
    args: ["update-ref", "refs/remotes/origin/main", commit],
    env,
    timeout: 30_000,
  });
  runTempGit({
    repo,
    args: ["config", "user.name", "UT-TDD isolated codemod"],
    env,
    timeout: 30_000,
  });
  runTempGit({
    repo,
    args: ["config", "user.email", "ut-tdd-isolated@example.invalid"],
    env,
    timeout: 30_000,
  });
}

function readTrustedInputs(
  git: GitCommandPort,
  repo: string,
  request: Parameters<RestructureCodemodPort["buildExpectedTree"]>[0],
): { ok: true; baseCommit: string } | { ok: false; exitCode: number; stopReasons: string[] } {
  if (codemodEntryKind(request.codemodEntryPath) === "rejected")
    return fail(2, "pinned codemod entry must be a separate script under dev/scripts/");
  const tree = readTree(git, request.codemodCommit);
  const entry = tree.get(request.codemodEntryPath);
  if (!entry || entry.type !== "blob" || !["100644", "100755"].includes(entry.mode))
    return fail(2, "pinned codemod entry is not a regular file in the trusted commit");
  if (!existsSync(join(repo, ...request.codemodEntryPath.split("/"))))
    return fail(2, "pinned codemod entry is missing");
  const table = tree.get(request.moveTablePath);
  if (!table || table.type !== "blob") return fail(2, "pinned move table is missing");
  const baseCommit = movesBaseCommit(readBlob(git, table.oid));
  return baseCommit ? { ok: true, baseCommit } : fail(2, "move table base_commit is missing");
}

function makeEffectiveTree({
  repo,
  tempRoot,
  baseCommit,
  overlay,
  env,
}: {
  repo: string;
  tempRoot: string;
  baseCommit: string;
  overlay: readonly { path: string; mode: string; oid: string }[];
  env: NodeJS.ProcessEnv;
}): string | null {
  const indexEnv = { ...env, GIT_INDEX_FILE: join(tempRoot, "effective.index") };
  runTempGit({ repo, args: ["read-tree", baseCommit], env: indexEnv, timeout: 30_000 });
  const indexInput = Buffer.concat(
    overlay.map((entry) => Buffer.from(`${entry.mode} ${entry.oid}\t${entry.path}\0`, "utf8")),
  );
  runTempGit({
    repo,
    args: ["update-index", "-z", "--index-info"],
    env: indexEnv,
    timeout: 30_000,
    input: indexInput,
  });
  const oid = runTempGit({ repo, args: ["write-tree"], env: indexEnv, timeout: 30_000 })
    .toString("ascii")
    .trim();
  return /^[0-9a-f]{40}$/.test(oid) ? oid : null;
}

function invokeInternalEntry({
  repo,
  reportFile,
  baseCommit,
  request,
  effectiveTreeOid,
  dependencyBootstrap,
  env,
}: {
  repo: string;
  reportFile: string;
  baseCommit: string;
  request: Parameters<RestructureCodemodPort["buildExpectedTree"]>[0];
  effectiveTreeOid: string;
  dependencyBootstrap: string[];
  env: NodeJS.ProcessEnv;
}): ReturnType<RestructureCodemodPort["buildExpectedTree"]> {
  const codemodEnv = {
    ...env,
    GIT_OBJECT_DIRECTORY: join(repo, ".git", "objects"),
    GIT_AUTHOR_NAME: "UT-TDD isolated codemod",
    GIT_AUTHOR_EMAIL: "ut-tdd-isolated@example.invalid",
    GIT_COMMITTER_NAME: "UT-TDD isolated codemod",
    GIT_COMMITTER_EMAIL: "ut-tdd-isolated@example.invalid",
    GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
  };
  const args = [
    "--base-commit",
    baseCommit,
    "--codemod-commit",
    request.codemodCommit,
    "--move-table",
    request.moveTablePath,
    "--move-table-sha256",
    request.moveTableSha256,
    "--report-file",
    reportFile,
  ];
  const runner = buildNodeRunner({
    repo,
    codemodEntryPath: request.codemodEntryPath,
    args,
    effectiveTreeOid,
    dependencyBootstrap,
  });
  let stdout: Buffer;
  try {
    stdout = runRestructureCodemodNode(runner, {
      cwd: repo,
      env: codemodEnv,
      timeout: 180_000,
    });
  } catch (error) {
    const report = readReport(reportFile);
    return {
      ok: false,
      exitCode: processExitCode(error),
      stopReasons: failureReasons(reportFile, error),
      ...(report ? { report } : {}),
    };
  }
  const commit = stdout.toString("utf8").trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) return fail(1, "codemod returned no commit oid");
  const report = readReport(reportFile) as Record<string, unknown> | undefined;
  const treeOid = typeof report?.tree_oid === "string" ? report.tree_oid : "";
  if (!/^[0-9a-f]{40}$/.test(treeOid)) return fail(1, "codemod report has no tree oid");
  if (report?.effective_tree !== effectiveTreeOid)
    return fail(1, "codemod report has wrong effective tree");
  const comparisonCommitError = verifyComparisonCommit({
    repo,
    commit,
    baseCommit,
    treeOid,
    env: codemodEnv,
  });
  if (comparisonCommitError) return fail(1, comparisonCommitError);
  const port = tempGitPort(repo, codemodEnv);
  return {
    ok: true,
    treeOid,
    report,
    treeEntries: readTree(port, treeOid),
    effectiveTreeOid,
    effectiveTreeEntries: readTree(port, effectiveTreeOid),
    comparisonCommitVerified: true,
  };
}

function verifyComparisonCommit({
  repo,
  commit,
  baseCommit,
  treeOid,
  env,
}: {
  repo: string;
  commit: string;
  baseCommit: string;
  treeOid: string;
  env: NodeJS.ProcessEnv;
}): string | null {
  if (!/^[0-9a-f]{40}$/.test(commit)) return "comparison commit oid is not a raw full SHA";
  try {
    const type = runTempGit({ repo, args: ["cat-file", "-t", commit], env, timeout: 30_000 })
      .toString("ascii")
      .trim();
    if (type !== "commit") return "comparison object is not a raw commit";
    const object = runTempGit({
      repo,
      args: ["cat-file", "-p", commit],
      env,
      timeout: 30_000,
    }).toString("utf8");
    const headerBlock = object.split(/\r?\n\r?\n/, 1)[0] ?? "";
    const headers = headerBlock.split(/\r?\n/);
    const treeLines = headers.filter((line) => line.startsWith("tree "));
    const parentLines = headers.filter((line) => line.startsWith("parent "));
    if (treeLines.length !== 1) return "comparison commit must have exactly one tree header";
    if (treeLines[0] !== `tree ${treeOid}`) return "comparison commit tree does not match TE";
    if (parentLines.length !== 1) return "comparison commit must have exactly one parent";
    if (parentLines[0] !== `parent ${baseCommit}`)
      return "comparison commit parent does not match T0";
    return null;
  } catch {
    return "comparison commit object is unavailable in isolated object database";
  }
}

function buildNodeRunner({
  repo,
  codemodEntryPath,
  args,
  effectiveTreeOid,
  dependencyBootstrap,
}: {
  repo: string;
  codemodEntryPath: string;
  args: string[];
  effectiveTreeOid: string;
  dependencyBootstrap: string[];
}): string[] {
  return [
    ...dependencyBootstrap,
    "--input-type=module",
    "-e",
    `import { pathToFileURL } from "node:url"; import { writeFileSync } from "node:fs"; import { resolve } from "node:path"; const [entry, ...rest] = process.argv.slice(1); const effectiveTree = rest.pop(); const mod = await import(pathToFileURL(entry)); const result = mod.runCodemodWithEffectiveTree(rest, effectiveTree); if (!result.reportFile) throw new Error("missing report path"); writeFileSync(resolve(result.reportFile), JSON.stringify(result.report, null, 2) + "\\n", "utf8"); if (result.commitOid) process.stdout.write(result.commitOid + "\\n"); process.exitCode = result.exit_code;`,
    "--",
    join(repo, ...codemodEntryPath.split("/")),
    ...args,
    effectiveTreeOid,
  ];
}

function processExitCode(error: unknown): number {
  return typeof error === "object" && error && "status" in error && typeof error.status === "number"
    ? error.status
    : 1;
}

function fail(exitCode: number, reason: string) {
  return { ok: false as const, exitCode, stopReasons: [reason] };
}

function cleanGitEnvironment(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => {
      const name = key.toUpperCase();
      return (
        ![
          "GIT_DIR",
          "GIT_COMMON_DIR",
          "GIT_OBJECT_DIRECTORY",
          "GIT_ALTERNATE_OBJECT_DIRECTORIES",
          "GIT_INDEX_FILE",
          "GIT_WORK_TREE",
          "GIT_CEILING_DIRECTORIES",
          "GIT_DISCOVERY_ACROSS_FILESYSTEM",
          "GIT_TEMPLATE_DIR",
        ].includes(name) &&
        !name.startsWith("GIT_CONFIG_") &&
        !name.startsWith("GIT_AUTHOR_") &&
        !name.startsWith("GIT_COMMITTER_") &&
        name !== "GIT_CONFIG"
      );
    }),
  );
  return { ...inherited, ...overrides };
}

function runTempGit({ repo, args, env, timeout, input }: TempGitCommand): Buffer {
  return Buffer.from(new SystemGitCommandPort(repo).run(args, { env, timeout, input }));
}

function tempGitPort(repo: string, env: NodeJS.ProcessEnv): GitCommandPort {
  const port = new SystemGitCommandPort(repo);
  return { run: (args) => port.run(args, { env, timeout: 30_000 }) };
}

function failureReasons(reportFile: string, error: unknown): string[] {
  const fallback = errorMessage(error);
  try {
    const report = JSON.parse(readFileSync(reportFile, "utf8")) as {
      stop_reasons?: { reason?: string; detail?: string }[];
    };
    if (Array.isArray(report.stop_reasons))
      return report.stop_reasons.map(
        (reason) => `${reason.reason ?? "unknown"}: ${reason.detail ?? ""}`,
      );
  } catch {
    /* use the process error when the report is unavailable */
  }
  return [fallback];
}

function readReport(reportFile: string): unknown | undefined {
  try {
    return JSON.parse(readFileSync(reportFile, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
