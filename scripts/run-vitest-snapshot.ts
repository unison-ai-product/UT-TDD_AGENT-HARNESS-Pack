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
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { dirname, join, relative, resolve, win32 } from "node:path";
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

/**
 * 一時 directory の削除の再試行。Node は i 回目の前に i * retryDelay 待つので、上限は約 11 秒。
 * 50ms (約 3 秒) では、directory を cwd に持つ process の終了が遅い場合に間に合わない (#2868)。
 * 成功する削除は待たない。上限を超えたら従来どおり失敗させる。
 */
const SNAPSHOT_REMOVE_OPTIONS = {
  recursive: true,
  force: true,
  maxRetries: 10,
  retryDelay: 200,
} as const;

export function removeSnapshot(snapshotRoot: string, remove = rmSync): void {
  const failures: unknown[] = [];
  try {
    remove(snapshotRoot, SNAPSHOT_REMOVE_OPTIONS);
  } catch (error) {
    failures.push(error);
  }
  if (failures.length > 0)
    throw new AggregateError(failures, "vitest snapshot cleanup failed");
}

type ProcessListRunner = (
  command: string,
  args: string[],
  options: { encoding: "utf8"; timeout: number; maxBuffer: number; windowsHide: true },
) => { status: number | null; stdout: string | null };

export interface HolderScope {
  runnerPid: number;
  runnerStartedAt: number;
  roots: string[];
  /** log に出してよい repo 相対 path。command line からはこの一覧にある文字列だけを出す。 */
  knownPaths: string[];
}

interface ProcessRow {
  ProcessId: number;
  ParentProcessId: number;
  Name: string | null;
  Started: string | null;
  Command: string | null;
}

/** runner の子孫か。途中の親が終了していれば、runner より後に起動した孤児も含める。 */
function startedByThisRun(
  row: ProcessRow,
  table: Map<number, ProcessRow>,
  scope: HolderScope,
): boolean {
  let current = row;
  for (const seen = new Set<number>(); !seen.has(current.ProcessId); ) {
    seen.add(current.ProcessId);
    if (current.ParentProcessId === scope.runnerPid) return true;
    const parent = table.get(current.ParentProcessId);
    if (!parent) return Date.parse(current.Started ?? "") >= scope.runnerStartedAt;
    current = parent;
  }
  return false;
}

/** 生の command line は返さない。固定の項目と、照合できた既知の path だけを組み立てる。 */
function holderLine(row: ProcessRow, underSnapshot: boolean, knownPaths: string[]): string {
  const command = ` ${(row.Command ?? "").replaceAll("\\", "/").replaceAll('"', " ")} `;
  const script = knownPaths.find(
    (path) => command.includes(`/${path} `) || command.includes(` ${path} `),
  );
  const started = /^[\d\-T:.+Z]+$/.test(row.Started ?? "") ? row.Started : "unknown";
  return (
    `pid=${Number(row.ProcessId)} ppid=${Number(row.ParentProcessId)} started=${started} ` +
    `under-snapshot=${underSnapshot} script=${script ?? "unknown"}`
  );
}

/**
 * cleanup の失敗時に、directory を掴んでいる可能性のある node process を log に残す (#2868)。
 * 診断だけで process は止めない。引数は secret や個人の path を含みうるので出さない。
 */
export function describeNodeProcesses(
  scope: HolderScope,
  platform: NodeJS.Platform = process.platform,
  list: ProcessListRunner = spawnSync,
): string[] {
  if (platform !== "win32") return [];
  const script =
    "Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, " +
    "@{n='Started';e={if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') }}}, " +
    "@{n='Command';e={if ($_.Name -eq 'node.exe') { $_.CommandLine }}} | ConvertTo-Json -Compress";
  try {
    const result = list("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    if (result.status !== 0) throw new Error("process query failed");
    const rows = JSON.parse(result.stdout ?? "") as ProcessRow[];
    const table = new Map(rows.map((row) => [row.ProcessId, row]));
    // 8.3 形式の path でも照合できるよう、実行ごとに一意な directory 名で比べる。
    const rootNames = scope.roots.map((root) => win32.basename(root));
    const lines: string[] = [];
    let unrelated = 0;
    for (const row of rows) {
      if (row.Name !== "node.exe" || row.ProcessId === scope.runnerPid) continue;
      const underSnapshot = rootNames.some((name) => row.Command?.includes(name));
      if (underSnapshot || startedByThisRun(row, table, scope))
        lines.push(holderLine(row, underSnapshot, scope.knownPaths));
      else unrelated += 1;
    }
    return [...lines, `unrelated-node-processes=${unrelated}`];
  } catch {
    return ["node process list is unavailable"];
  }
}

/** 診断が失敗しても、元の cleanup の error をそのまま投げる。 */
export function rethrowWithHolders(
  cleanupError: unknown,
  describe: () => string[],
  write = (line: string): void => {
    process.stderr.write(`snapshot-cleanup-holder ${line}\n`);
  },
): never {
  try {
    for (const line of describe()) write(line);
  } catch {
    // 診断の失敗は、元の error を置き換えない。
  }
  throw cleanupError;
}

/** repo の script・source・test の相対 path。移動の前後どちらの配置も見る。 */
function knownRepoPaths(repoRoot: string): string[] {
  return ["", "dev"].flatMap((base) =>
    ["scripts", "src", "tests"].flatMap((dir) => {
      const root = join(repoRoot, base, dir);
      if (!existsSync(root)) return [];
      return readdirSync(root, { recursive: true, encoding: "utf8" })
        .filter((file) => /\.(?:ts|mjs|js)$/.test(file))
        .map((file) => `${dir}/${file.replaceAll("\\", "/")}`);
    }),
  );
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

function unknownSnapshotOption(
  args: readonly string[],
  token: string,
  optionName = token.startsWith("--") ? token.split("=")[0] : token,
): SnapshotRunnerArgs {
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

export function parseSnapshotRunnerArgs(args: readonly string[]): SnapshotRunnerArgs {
  assertBatchVitestArgs(args);
  const separatorIndex = args.indexOf("--");
  const wrapperArgs = separatorIndex < 0 ? args : args.slice(0, separatorIndex);

  for (let index = 0; index < wrapperArgs.length; index += 1) {
    const token = wrapperArgs[index];
    if (!token) continue;
    if (SNAPSHOT_VALUE_OPTIONS.includes(token as (typeof SNAPSHOT_VALUE_OPTIONS)[number])) {
      const value = wrapperArgs[index + 1];
      if (value && (/^(--config(?:=|$)|-c(?:=|$))/.test(value) || /^-+no-config$/.test(value))) {
        if (value === "-c" && (!wrapperArgs[index + 2] || wrapperArgs[index + 2]?.startsWith("-"))) {
          index += 1;
          continue;
        }
        return unknownSnapshotOption(args, value);
      }
      index += 1;
      continue;
    }
    const configSpelling =
      token === "--config" || token.startsWith("--config=") || token.startsWith("-c=") || token === "-c";
    const noConfigSpelling = /^-+no-config$/.test(token ?? "");
    if (noConfigSpelling) {
      return unknownSnapshotOption(args, token);
    }
    if (configSpelling) return unknownSnapshotOption(args, token);
  }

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
    return unknownSnapshotOption(args, token, optionName);
  }

  if (separatorIndex >= 0) {
    const misplacedPath = args
      .slice(separatorIndex + 1)
      .find((token) => token.startsWith("dev/tests/") || token.endsWith(".test.ts"));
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
  `Usage: node dev/scripts/run-vitest-snapshot.ts [options] [test paths] [-- <Vitest arguments>]\n` +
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
      run(node, buildSnapshotVitestArgs(snapshotRoot, args), snapshotRoot, {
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
  finishSnapshotRun({ ...roots, repoRoot }, primaryError, sealedReferenceFingerprint);
}

/** Pick exactly one snapshot config; duplicate paths must have identical bytes. */
export function resolveSnapshotVitestConfig(snapshotRoot: string): string {
  const root = resolve(snapshotRoot);
  const oldConfig = join(root, "vitest.config.ts");
  const newConfig = join(root, "dev", "vitest.config.ts");
  const oldExists = existsSync(oldConfig);
  const newExists = existsSync(newConfig);
  if (!oldExists && !newExists) throw new Error("snapshot Vitest config is missing");
  if (oldExists && newExists && !readFileSync(oldConfig).equals(readFileSync(newConfig))) {
    throw new Error("snapshot Vitest configs conflict");
  }
  return oldExists ? oldConfig : newConfig;
}

export function buildSnapshotVitestArgs(snapshotRoot: string, args: readonly string[]): string[] {
  assertBatchVitestArgs(args);
  const config = resolveSnapshotVitestConfig(snapshotRoot);
  return [join("node_modules", "vitest", "vitest.mjs"), "run", "--config", config, ...args];
}

/** reference の照合と後片付け。どちらかが失敗すれば最初の失敗に重ねて投げる。 */
function finishSnapshotRun(
  { snapshotRoot, referenceRoot, cacheRoot, repoRoot }: SnapshotWorkRoots & { repoRoot: string },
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
  try {
    measureSnapshotStage("cleanup", () =>
      finishSnapshotCleanup(primaryError, [
        () => unsealReference(referenceRoot),
        () => removeSnapshot(referenceRoot),
        () => removeSnapshot(snapshotRoot),
        () => rmSync(cacheRoot, SNAPSHOT_REMOVE_OPTIONS),
      ]),
    );
  } catch (cleanupError) {
    rethrowWithHolders(cleanupError, () =>
      describeNodeProcesses({
        runnerPid: process.pid,
        runnerStartedAt: Date.now() - process.uptime() * 1000,
        roots: [snapshotRoot, referenceRoot, cacheRoot],
        knownPaths: knownRepoPaths(repoRoot),
      }),
    );
  }
  if (primaryError) throw primaryError;
}

// ---- 同時実行の排他 (issue #1665、dev/docs/design/harness/L6-function-design/snapshot-runner-lock.md) ----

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
