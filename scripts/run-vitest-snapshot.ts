import "../src/runtime/windows-hide.ts";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { dirname, join, relative, win32 } from "node:path";
import { resolveDefaultBranchRef } from "../src/git/default-branch.ts";
import {
  acquireSnapshotLock,
  parseSnapshotLockWaitMs,
  snapshotStageEnv,
} from "../src/runtime/snapshot-runner-lock.ts";
import {
  defaultSnapshotLockDeps,
  releaseSnapshotLock,
  type SnapshotRunnerMainDeps,
  snapshotBusyLines,
} from "../src/runtime/snapshot-runner-lock-node.ts";
import { hashFileChunkedWithDiagnostics } from "../tests/support/chunked-hash.ts";

function run(
  command: string,
  args: string[],
  cwd: string,
  env = process.env,
): void {
  const result = spawnSync(command, args, { cwd, env, stdio: "inherit", windowsHide: true });
  if (result.status !== 0 || result.error) {
    throw new Error(
      `${command} ${args.join(" ")} failed: ${result.error?.message ?? result.status}`,
    );
  }
}

function output(command: string, args: string[], cwd: string): string | null {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", windowsHide: true });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function resolveNodeBinary(current = process.execPath): string {
  return current;
}

export function resolveNpmCli(nodeBinary = resolveNodeBinary()): string {
  // npm を .cmd shim (cmd.exe/conhost 再導入) なしで起動するため npm-cli.js を直接指す。
  // Windows: <nodedir>/node_modules/npm/bin/npm-cli.js
  // POSIX:   <nodedir>/../lib/node_modules/npm/bin/npm-cli.js
  const nodeDir = dirname(nodeBinary === "node" ? (output("node", ["-e", "console.log(process.execPath)"], process.cwd()) ?? "node") : nodeBinary);
  const candidates = [
    join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`npm-cli.js not found next to node executable (${nodeDir})`);
}

export function canonicalPath(path: string): string {
  const resolved = realpathSync.native(path).replaceAll("\\", "/");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export type SnapshotSource =
  { kind: "git"; revision: string } | { kind: "copy" };

export interface SnapshotStageTiming {
  readonly stage: string;
  readonly durationMs: number;
}

export interface SnapshotStageMeasurementOptions {
  readonly now?: () => number;
  readonly enabled?: boolean;
  readonly write?: (text: string) => void;
}

export function snapshotTimingLines(timings: readonly SnapshotStageTiming[]): string[] {
  return timings.map(({ stage, durationMs }) => `snapshot-stage ${stage} ${durationMs.toFixed(1)}ms`);
}

export function shouldEmitSnapshotTimings(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.UT_TDD_SNAPSHOT_TIMING === "1" || env.CI === "true";
}

export function emitSnapshotTimings(
  timings: readonly SnapshotStageTiming[],
  enabled = shouldEmitSnapshotTimings(),
  write: (text: string) => void = (text) => process.stderr.write(text),
): void {
  if (!enabled || timings.length === 0) return;
  write(`${snapshotTimingLines(timings).join("\n")}\n`);
}

export function measureSnapshotStage<T>(
  stage: string,
  action: () => T,
  options: SnapshotStageMeasurementOptions = {},
): T {
  const now = options.now ?? (() => performance.now());
  const started = now();
  try {
    return action();
  } finally {
    const timing = {
      stage,
      durationMs: now() - started,
    };
    // Emit a completed stage immediately. A later stage can hang or be killed,
    // and the measurements completed before that point must remain observable.
    emitSnapshotTimings(
      [timing],
      options.enabled ?? shouldEmitSnapshotTimings(),
      options.write,
    );
  }
}

export function resolveSnapshotSource(repoRoot: string): SnapshotSource {
  const topLevel = output("git", ["rev-parse", "--show-toplevel"], repoRoot);
  if (!topLevel || canonicalPath(topLevel) !== canonicalPath(repoRoot))
    return { kind: "copy" };
  const revision = output("git", ["rev-parse", "HEAD"], repoRoot);
  if (!revision) throw new Error("snapshot source HEAD cannot be resolved");
  return { kind: "git", revision };
}

export function parseSnapshotDirtyPaths(status: string): string[] | null {
  const fields = status.split("\0");
  const paths: string[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (!field) continue;
    if (field.length < 4 || field[2] !== " ") return null;
    paths.push(field.slice(3));
    if (field[0] === "R" || field[0] === "C" || field[1] === "R" || field[1] === "C") {
      const sourcePath = fields[index + 1];
      if (!sourcePath) return null;
      paths.push(sourcePath);
      index += 1;
    }
  }
  return paths.sort();
}

function snapshotDirtyPaths(repoRoot: string): string[] | null {
  const result = spawnSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error || result.status !== 0)
    return null;
  return parseSnapshotDirtyPaths(result.stdout);
}

export function reportSnapshotSource(source: SnapshotSource, repoRoot: string): void {
  if (source.kind === "copy") {
    process.stdout.write(`source: copy (commit なし)\nsource path: ${repoRoot}\n`);
    return;
  }

  process.stdout.write(`snapshot source: git commit ${source.revision}\n`);
  const dirtyPaths = snapshotDirtyPaths(repoRoot);
  if (dirtyPaths === null) {
    process.stderr.write(
      `warning: working-tree status is unavailable; validating commit ${source.revision}, but uncommitted paths could not be enumerated.\n`,
    );
    return;
  }
  if (dirtyPaths.length === 0) return;

  process.stderr.write(
    `warning: uncommitted working-tree differences are excluded; validating commit ${source.revision}, not the working tree. Paths:\n${dirtyPaths.map((path) => `  ${JSON.stringify(path)}`).join("\n")}\n`,
  );
}

/**
 * snapshot 内で default branch の ref を解決できるようにするための注入情報 (PLAN-L7-461)。
 *
 * snapshot は clone なので、CI checkout のように local branch を持たない面
 * (detached HEAD + remote-tracking ref のみ) から作ると default branch の ref が消える。
 * ref 依存の doctor check — `memory-sync` (`git ls-tree origin/main`) と
 * `merged-plan-status` (canonical target 解決、issue #186) — は snapshot 内で
 * 評価不能になり、前者は判定が変わり後者は throw する。producer と consumer で
 * 同じ観測をするために、作成時に ref→SHA をそのまま持ち込む。
 */
export type { DefaultBranchRef } from "../src/git/default-branch.ts";
export { resolveDefaultBranchRef } from "../src/git/default-branch.ts";

/**
 * 解決済みの default branch ref を snapshot へ複製する。HEAD は動かさない
 * (検証対象 revision は不変)。
 */
export function injectDefaultBranchRef(
  snapshotRoot: string,
  sourceRepo: string,
  ref: { branch: string; ref: string; sha: string },
): void {
  const target = `refs/remotes/origin/${ref.branch}`;
  run("git", ["fetch", "--no-tags", "--quiet", sourceRepo, `+${ref.ref}:${target}`], snapshotRoot);
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", target], snapshotRoot);
}

export function removeSnapshot(snapshotRoot: string, remove = rmSync): void {
  const failures: unknown[] = [];
  try {
    remove(snapshotRoot, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  } catch (error) {
    failures.push(error);
  }
  if (failures.length > 0)
    throw new AggregateError(failures, "vitest snapshot cleanup failed");
}

export function createSnapshot(
  repoRoot: string,
  snapshotRoot: string,
  source = resolveSnapshotSource(repoRoot),
): void {
  if (source.kind === "git") {
    const originCustodyRefs = ["origin/main", "origin/HEAD"]
      .map((ref) => ({
        ref,
        revision: output("git", ["rev-parse", "--verify", `${ref}^{commit}`], repoRoot),
      }))
      .filter(
        (entry): entry is { ref: string; revision: string } => entry.revision !== null,
      );
    run(
      "git",
      [
        "clone",
        "--no-hardlinks",
        // Avoid filesystem-copying transient object metadata that Git maintenance may remove.
        "--no-local",
        "--no-checkout",
        repoRoot,
        snapshotRoot,
      ],
      repoRoot,
    );
    run("git", ["checkout", "--detach", source.revision], snapshotRoot);
    for (const { ref, revision } of originCustodyRefs) {
      if (output("git", ["cat-file", "-e", `${revision}^{commit}`], snapshotRoot) === null) {
        run("git", ["fetch", "--no-tags", repoRoot, revision], snapshotRoot);
      }
      run("git", ["update-ref", `refs/remotes/${ref}`, revision], snapshotRoot);
    }
    if (output("git", ["rev-parse", "HEAD"], snapshotRoot) !== source.revision)
      throw new Error("snapshot revision mismatch");
    // ref 依存 check を producer / consumer で同値にする (PLAN-L7-461)。
    // 解決できない面では注入せず、従来どおり fail-close させる。
    const defaultBranchRef = resolveDefaultBranchRef(repoRoot);
    if (defaultBranchRef) injectDefaultBranchRef(snapshotRoot, repoRoot, defaultBranchRef);
    return;
  }
  cpSync(repoRoot, snapshotRoot, {
    recursive: true,
    filter: (path) =>
      !relative(repoRoot, path)
        .split(/[\\/]/)
        .some((part) => [".git", ".ut-tdd", "node_modules"].includes(part)),
  });
}

export function snapshotContentFingerprint(root: string): string {
  const entries: string[] = [];
  const visit = (path: string): void => {
    const rel = relative(root, path).replaceAll("\\", "/");
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      entries.push(`link:${rel}:${readlinkSync(path)}`);
      return;
    }
    if (stat.isDirectory()) {
      entries.push(`dir:${rel}`);
      for (const entry of readdirSync(path).sort()) visit(join(path, entry));
      return;
    }
    entries.push(
      `file:${rel}:${hashFileChunkedWithDiagnostics("snapshot fingerprint", path, rel, stat.size)}`,
    );
  };
  visit(root);
  return createHash("sha256").update(entries.join("\n")).digest("hex");
}

export function assertSnapshotContentMatch(executionRoot: string, referenceRoot: string): void {
  if (snapshotContentFingerprint(executionRoot) !== snapshotContentFingerprint(referenceRoot))
    throw new Error("snapshot content mismatch");
}

export function assertSnapshotFingerprint(root: string, expectedFingerprint: string): void {
  if (snapshotContentFingerprint(root) !== expectedFingerprint)
    throw new Error("snapshot reference fingerprint mismatch");
}

export function assertBatchVitestArgs(args: readonly string[]): void {
  if (args.some((arg) => arg === "-w" || arg === "--watch" || arg.startsWith("--watch=")))
    throw new Error("vitest snapshot runner is batch-only; watch mode would observe a stale snapshot");
}

const SNAPSHOT_VALUE_OPTIONS = [
  "-t",
  "--testNamePattern",
  "--reporter",
  "--maxWorkers",
  "--shard",
  "--exclude",
  "--pool",
  "--outputFile",
] as const;
const SNAPSHOT_FLAG_OPTIONS = ["--browser"] as const;
const SNAPSHOT_ALLOWED_OPTIONS = [
  ...SNAPSHOT_VALUE_OPTIONS,
  ...SNAPSHOT_FLAG_OPTIONS,
].join(", ");

export type SnapshotRunnerArgs =
  | { kind: "help"; args: readonly string[] }
  | { kind: "unknown-option"; args: readonly string[]; token: string; message: string }
  | { kind: "run"; args: readonly string[] };

export function parseSnapshotRunnerArgs(args: readonly string[]): SnapshotRunnerArgs {
  assertBatchVitestArgs(args);
  const separatorIndex = args.indexOf("--");
  const wrapperArgs = separatorIndex < 0 ? args : args.slice(0, separatorIndex);

  for (let index = 0; index < wrapperArgs.length; index += 1) {
    const token = wrapperArgs[index];
    if (token === "-h" || token === "--help") return { kind: "help", args };
    if (!token.startsWith("-")) continue;

    if (SNAPSHOT_VALUE_OPTIONS.includes(token as (typeof SNAPSHOT_VALUE_OPTIONS)[number])) {
      index += 1;
      continue;
    }
    if (
      SNAPSHOT_VALUE_OPTIONS.some((option) =>
        token.startsWith(`${option}=`),
      ) || SNAPSHOT_FLAG_OPTIONS.includes(token as (typeof SNAPSHOT_FLAG_OPTIONS)[number])
    ) {
      continue;
    }

    const optionName = token.startsWith("--") ? token.split("=")[0] : token;
    return {
      kind: "unknown-option",
      args,
      token: optionName,
      message:
        `Unknown snapshot runner option ${JSON.stringify(token)}. ` +
        `Allowed options: ${SNAPSHOT_ALLOWED_OPTIONS}. ` +
        "To pass other Vitest arguments, use -- as a standalone token before them.",
    };
  }

  if (separatorIndex >= 0) {
    const misplacedPath = args
      .slice(separatorIndex + 1)
      .find((token) => token.startsWith("tests/") || token.endsWith(".test.ts"));
    if (misplacedPath) {
      return {
        kind: "unknown-option",
        args,
        token: misplacedPath,
        message:
          `Snapshot runner test path ${JSON.stringify(misplacedPath)} appears after --. ` +
          "Move test paths before --; arguments after -- are passed to Vitest.",
      };
    }
  }

  return { kind: "run", args };
}

const SNAPSHOT_RUNNER_USAGE =
  `Usage: node scripts/run-vitest-snapshot.ts [options] [test paths] [-- <Vitest arguments>]\n` +
  `Options: ${SNAPSHOT_ALLOWED_OPTIONS}, --help, -h\n`;

export function assertNotRoot(getuid = process.getuid): void {
  if (!getuid || getuid() !== 0) return;
  throw new Error(
    "vitest snapshot runner refuses to run as root (uid=0); chmod-based reference seal " +
      "(0o555/0o444) is a DAC permission that root bypasses, so the reference tree would not " +
      "be protected and the suite would fail late with an unrelated " +
      "'snapshot reference fingerprint mismatch' instead of this cause. Re-run as a non-root user.",
  );
}

export function finishSnapshotCleanup(
  primaryError: unknown,
  cleanups: Array<() => void>,
): void {
  const cleanupFailures: unknown[] = [];
  for (const cleanup of cleanups) {
    try {
      cleanup();
    } catch (error) {
      cleanupFailures.push(error);
    }
  }
  if (cleanupFailures.length === 0) return;
  if (primaryError)
    throw new AggregateError(
      [primaryError, ...cleanupFailures],
      "vitest execution and cleanup failed",
    );
  throw new AggregateError(cleanupFailures, "vitest snapshot cleanup failed");
}

export function copyReferenceRuntimeInputs(
  snapshotRoot: string,
  referenceRoot: string,
): void {
  const database = join(snapshotRoot, ".ut-tdd", "harness.db");
  if (existsSync(database)) {
    mkdirSync(join(referenceRoot, ".ut-tdd"), { recursive: true });
    copyFileSync(database, join(referenceRoot, ".ut-tdd", "harness.db"));
  }
  const lifecycleLog = join(
    snapshotRoot,
    ".ut-tdd",
    "logs",
    "feedback-lifecycle.jsonl",
  );
  if (!existsSync(lifecycleLog)) return;
  mkdirSync(join(referenceRoot, ".ut-tdd", "logs"), { recursive: true });
  copyFileSync(
    lifecycleLog,
    join(referenceRoot, ".ut-tdd", "logs", "feedback-lifecycle.jsonl"),
  );
}

function chmodTree(root: string, directoryMode: number, fileMode: number): void {
  const visit = (path: string): void => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return;
    if (!stat.isDirectory()) {
      chmodSync(path, fileMode);
      return;
    }
    for (const entry of readdirSync(path)) visit(join(path, entry));
    chmodSync(path, directoryMode);
  };
  visit(root);
}

export function sealReference(referenceRoot: string): void {
  if (process.platform !== "win32") {
    chmodTree(referenceRoot, 0o555, 0o444);
    return;
  }
  const identity = output("whoami", [], referenceRoot);
  if (!identity) throw new Error("reference snapshot identity cannot be resolved");
  for (const command of windowsSealCommands(referenceRoot, identity))
    run(command.file, command.args, referenceRoot);
}

export interface WindowsSealCommand {
  file: "attrib" | "icacls";
  args: string[];
}

export function windowsSealCommands(
  referenceRoot: string,
  identity: string,
): WindowsSealCommand[] {
  if (!identity.trim()) throw new Error("reference snapshot identity cannot be empty");
  return [
    { file: "attrib", args: ["+R", win32.join(referenceRoot, "*"), "/S"] },
    {
      file: "icacls",
      args: [referenceRoot, "/deny", `${identity}:(OI)(CI)(WD,AD)`, "/T", "/C", "/Q"],
    },
  ];
}

export function unsealReference(referenceRoot: string): void {
  if (!existsSync(referenceRoot)) return;
  if (process.platform !== "win32") {
    chmodTree(referenceRoot, 0o755, 0o644);
    return;
  }
  const identity = output("whoami", [], referenceRoot);
  if (!identity) throw new Error("reference snapshot identity cannot be resolved");
  run("attrib", ["-R", join(referenceRoot, "*"), "/S"], referenceRoot);
  run(
    "icacls",
    [referenceRoot, "/remove:d", identity, "/T", "/C", "/Q"],
    referenceRoot,
  );
}

export function runSnapshotTests(
  args = process.argv.slice(2),
  repoRoot = process.cwd(),
  getuid = process.getuid,
): void {
  const parsedArgs = parseSnapshotRunnerArgs(args);
  if (parsedArgs.kind === "help") {
    process.stdout.write(SNAPSHOT_RUNNER_USAGE);
    return;
  }
  if (parsedArgs.kind === "unknown-option") throw new Error(parsedArgs.message);
  assertNotRoot(getuid);
  runSnapshotStages(parsedArgs.args, repoRoot, process.env);
}

type SnapshotWorkRoots = { snapshotRoot: string; referenceRoot: string; cacheRoot: string };

function snapshotWorkRoots(): SnapshotWorkRoots {
  const stamp = `${process.pid}-${Date.now()}`;
  const snapshotRoot = join(tmpdir(), `ut-tdd-vitest-${stamp}`);
  const referenceRoot = join(tmpdir(), `ut-tdd-vitest-head-${stamp}`);
  const cacheRoot = join(tmpdir(), `ut-tdd-vitest-cache-${stamp}`);
  return { snapshotRoot, referenceRoot, cacheRoot };
}

/** 準備・vitest の各段を stageEnv で実行する (#1665: lock の token を子へ渡す)。 */
export function runSnapshotStages(
  args: readonly string[],
  repoRoot: string,
  stageEnv: NodeJS.ProcessEnv,
): void {
  const roots = snapshotWorkRoots();
  const { snapshotRoot, referenceRoot, cacheRoot } = roots;
  let primaryError: unknown;
  let sealedReferenceFingerprint: string | undefined;
  try {
    const node = measureSnapshotStage("resolve-node", () => resolveNodeBinary());
    const npmCli = measureSnapshotStage("resolve-npm", () => resolveNpmCli(node));
    const source = measureSnapshotStage("resolve-source", () =>
      resolveSnapshotSource(repoRoot),
    );
    measureSnapshotStage("report-source", () => reportSnapshotSource(source, repoRoot));
    measureSnapshotStage("create-execution-snapshot", () =>
      createSnapshot(repoRoot, snapshotRoot, source),
    );
    measureSnapshotStage("create-reference-snapshot", () =>
      createSnapshot(snapshotRoot, referenceRoot, resolveSnapshotSource(snapshotRoot)),
    );
    if (source.kind === "copy")
      measureSnapshotStage("assert-copy-content", () =>
        assertSnapshotContentMatch(snapshotRoot, referenceRoot),
      );
    measureSnapshotStage("npm-ci", () =>
      run(node, [npmCli, "ci", "--no-audit", "--no-fund"], snapshotRoot, stageEnv),
    );
    measureSnapshotStage("db-rebuild", () =>
      run(node, ["src/cli.ts", "db", "rebuild"], snapshotRoot, stageEnv),
    );
    measureSnapshotStage("copy-runtime-inputs", () =>
      copyReferenceRuntimeInputs(snapshotRoot, referenceRoot),
    );
    if (source.kind === "git")
      measureSnapshotStage("assert-reference-diff", () =>
        run(
          "git",
          ["diff", "--exit-code", "--", ":(exclude).ut-tdd/harness.db"],
          referenceRoot,
        ),
      );
    measureSnapshotStage("seal-reference", () => sealReference(referenceRoot));
    sealedReferenceFingerprint = measureSnapshotStage("fingerprint-reference", () =>
      snapshotContentFingerprint(referenceRoot),
    );
    measureSnapshotStage("vitest", () =>
      run(node, [join("node_modules", "vitest", "vitest.mjs"), "run", ...args], snapshotRoot, {
        ...stageEnv,
        INIT_CWD: snapshotRoot,
        UT_TDD_TEST_EXECUTION_ROOT: snapshotRoot,
        UT_TDD_TEST_FENCE_ROOT: repoRoot,
        UT_TDD_HEAD_SNAPSHOT_ROOT: referenceRoot,
        UT_TDD_UPDATE_CHECK_CACHE_DIR: cacheRoot,
        UT_TDD_VITEST_CACHE_DIR: join(cacheRoot, "vite"),
      }),
    );
  } catch (error) {
    primaryError = error;
  }
  finishSnapshotRun(roots, primaryError, sealedReferenceFingerprint);
}

/** reference の照合と後片付け。どちらかが失敗すれば最初の失敗に重ねて投げる。 */
function finishSnapshotRun(
  { snapshotRoot, referenceRoot, cacheRoot }: SnapshotWorkRoots,
  error: unknown,
  sealedReferenceFingerprint: string | undefined,
): void {
  let primaryError = error;
  if (sealedReferenceFingerprint) {
    try {
      measureSnapshotStage("verify-reference", () =>
        assertSnapshotFingerprint(referenceRoot, sealedReferenceFingerprint!),
      );
    } catch (verifyError) {
      primaryError = primaryError
        ? new AggregateError([primaryError, verifyError], "vitest execution and reference verification failed")
        : verifyError;
    }
  }
  measureSnapshotStage("cleanup", () =>
    finishSnapshotCleanup(primaryError, [
      () => unsealReference(referenceRoot),
      () => removeSnapshot(referenceRoot),
      () => removeSnapshot(snapshotRoot),
      () =>
        rmSync(cacheRoot, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 50,
        }),
    ]),
  );
  if (primaryError) throw primaryError;
}

// ---- 同時実行の排他 (issue #1665、docs/design/harness/L6-function-design/snapshot-runner-lock.md) ----

export function defaultSnapshotRunnerMainDeps(): SnapshotRunnerMainDeps {
  const write = (line: string) => process.stderr.write(`${line}\n`);
  return {
    acquire: (options) => acquireSnapshotLock(options, defaultSnapshotLockDeps(write)),
    release: releaseSnapshotLock,
    run: runSnapshotStages,
    parseWaitMs: parseSnapshotLockWaitMs,
    stageEnv: snapshotStageEnv,
    getuid: process.getuid,
    write,
  };
}

// runner の入口 (設計 §8・§9・§11)。引数・root・待ち時間の判定を取得より前に終え (I6)、取得してから
// run し、run の後に (失敗しても) 解放する (I7)。終了コード: busy 2、unavailable 3。
export function runSnapshotRunnerMain(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  deps: SnapshotRunnerMainDeps,
): number {
  const parsed = parseSnapshotRunnerArgs(argv);
  if (parsed.kind === "help") {
    process.stdout.write(SNAPSHOT_RUNNER_USAGE);
    return 0;
  }
  if (parsed.kind === "unknown-option") throw new Error(parsed.message);
  assertNotRoot(deps.getuid);
  const wait = deps.parseWaitMs(env.UT_TDD_SNAPSHOT_LOCK_WAIT_MS);
  if (!wait.ok) {
    deps.write(`snapshot-lock: invalid-wait ${wait.message}`);
    return 1;
  }
  const repoRoot = deps.repoRoot ?? process.cwd();
  const tmpRoot = deps.tmpRoot ?? tmpdir();
  const acquisition = deps.acquire({ tmpRoot, repoRoot, env, maxWaitMs: wait.ms });
  if (acquisition.kind === "busy") {
    for (const line of snapshotBusyLines(acquisition)) deps.write(line);
    return 2;
  }
  if (acquisition.kind === "unavailable") {
    deps.write(`snapshot-lock: unavailable reason=${acquisition.reason} lock=${acquisition.lockDir}`);
    return 3;
  }
  const stageEnv = deps.stageEnv(env, acquisition);
  try {
    deps.run(parsed.args, repoRoot, stageEnv);
  } finally {
    if (acquisition.kind === "acquired") deps.release(acquisition);
  }
  return 0;
}

if ((import.meta as ImportMeta & { main?: boolean }).main)
  process.exitCode = runSnapshotRunnerMain(
    process.argv.slice(2),
    process.env,
    defaultSnapshotRunnerMainDeps(),
  );
