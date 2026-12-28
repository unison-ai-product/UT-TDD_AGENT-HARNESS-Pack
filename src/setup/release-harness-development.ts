// UTV4-FR-071 / UTV4-AC-084 (issue #2066 slice A): このリポジトリの開発で、hook・gate・guard の判定を
// `.ut-tdd/` の下のリリース harness (launcher 経由) だけで行うことを確かめる。
// 契約: dev/docs/design/harness/L6-function-design/release-harness-development.md §3.1・§4
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type HookInvocation,
  parseCodexCommandString,
  parseHookInvocation,
} from "../lint/hook-invocation.ts";
import { MISSING_RUNTIME_GUARD_BOOTSTRAP } from "../lint/project-hook.ts";

export interface HookConfigFile {
  path: string;
  text: string;
}

export interface ResolutionFinding {
  path: string;
  command: string;
}

export interface SentinelProbeSpec {
  id: string;
  argv: string[];
  stdin: unknown;
  /** launcher の起動にそのまま渡す環境変数。 */
  env: Record<string, string>;
}

export interface SentinelProbeOutcome {
  id: string;
  exit_code: number;
  decision: "allow" | "deny";
  generation_id: string;
}

export interface SentinelProbeResult {
  probes: SentinelProbeOutcome[];
  markerCount: number;
  activeGenerationId: string;
  evidencePath: string;
  negativeControl: { markerPath: string; markerWritten: boolean; threw: boolean };
}

export const SENTINEL_MARKER = ".sentinel-marker";
export const PROBE_EVIDENCE_REL = ".ut-tdd/state/release-harness-probe-evidence.jsonl";
const SENTINEL_SOURCE = [
  'import { appendFileSync } from "node:fs";',
  'import { join } from "node:path";',
  `appendFileSync(join(process.env.CLAUDE_PROJECT_DIR ?? process.cwd(), ${JSON.stringify(SENTINEL_MARKER)}), "loaded " + import.meta.url + "\\n");`,
  'throw new Error("sentinel: development code was loaded");',
  "",
].join("\n");
// launcher の後ろに許す引数は、subcommand の語だけ (path や script を含まない)。
const PLAIN_WORD = /^[A-Za-z][A-Za-z0-9:_-]*$/;

function normalize(path: string): string {
  return path.replaceAll("\\", "/");
}

function entriesOf(text: string): Record<string, unknown>[] {
  const parsed = JSON.parse(text) as { hooks?: Record<string, { hooks?: unknown[] }[]> };
  const entries: Record<string, unknown>[] = [];
  for (const groups of Object.values(parsed.hooks ?? {}))
    for (const group of groups)
      for (const hook of group.hooks ?? []) entries.push(hook as Record<string, unknown>);
  return entries;
}

function invocationOf(entry: Record<string, unknown>): HookInvocation | null {
  if (entry.args === undefined) {
    const codex = parseCodexCommandString(entry.command);
    if (codex.ok) return codex.invocation;
  }
  return parseHookInvocation({ command: entry.command, args: entry.args });
}

function resolvesToLauncher(invocation: HookInvocation | null, launcherPath: string): boolean {
  if (!invocation || invocation.executable !== "node") return false;
  const launcher = normalize(launcherPath);
  const args = invocation.args;
  let rest: readonly string[];
  if (args[0] === "-e") {
    // setup が生成する Claude の guard 登録 (bootstrap)。bootstrap は launcher だけを起動する。
    if (args[1] !== MISSING_RUNTIME_GUARD_BOOTSTRAP) return false;
    if (normalize(args[2] ?? "") !== launcher) return false;
    rest = args.slice(3);
  } else {
    if (normalize(args[0] ?? "") !== launcher) return false;
    rest = args.slice(1);
  }
  return rest.every((word) => PLAIN_WORD.test(word));
}

/** 全 hook command の解決先を調べ、launcher 以外の解決先を finding として返す (代表だけを調べない)。 */
export function assertHooksResolveToLauncher(
  hookConfigs: readonly HookConfigFile[],
  launcherPath: string,
): ResolutionFinding[] {
  const findings: ResolutionFinding[] = [];
  for (const config of hookConfigs) {
    for (const entry of entriesOf(config.text)) {
      const invocation = invocationOf(entry);
      if (resolvesToLauncher(invocation, launcherPath)) continue;
      const display =
        invocation?.display ??
        [entry.command, ...(Array.isArray(entry.args) ? entry.args : [])].join(" ");
      findings.push({ path: config.path, command: display });
    }
  }
  return findings;
}

function activeGenerationId(consumerRoot: string): string {
  const pointer = JSON.parse(
    readFileSync(join(consumerRoot, ".ut-tdd", "runtime", "activation", "active.json"), "utf8"),
  ) as { bundle_path: string };
  const manifest = JSON.parse(
    readFileSync(join(pointer.bundle_path, "bundle-manifest.json"), "utf8"),
  ) as { identity: { generation_id: string } };
  return manifest.identity.generation_id;
}

function bundleGenerationId(bundleDir: string): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(bundleDir, "bundle-manifest.json"), "utf8")) as {
      identity?: { generation_id?: string };
    };
    return manifest.identity?.generation_id;
  } catch {
    return undefined;
  }
}

/**
 * 実行側の証跡: probe の起動で実際に走った node process の entry のうち、consumer の release harness の
 * bundle (`.ut-tdd/runtime/bundles/`) の下のものから、実行された generation_id を読む。
 * active.json の転記ではない (別 generation の bundle を実行すれば、その generation_id になる)。
 */
function executedGenerationId(consumerRoot: string, tracePath: string): string {
  if (!existsSync(tracePath)) return "";
  const generations = new Set<string>();
  // launcher は realpath で解決するため、短い形式の path (Windows の 8.3 など) の違いを両方受理する。
  const bundleRoots = [consumerRoot, realpathSync.native(consumerRoot)].map((root) =>
    normalize(join(root, ".ut-tdd", "runtime", "bundles")).toLowerCase(),
  );
  for (const line of readFileSync(tracePath, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    const argv = JSON.parse(line) as string[];
    const entry = argv[0] === undefined ? "" : normalize(argv[0]);
    if (!bundleRoots.some((root) => entry.toLowerCase().startsWith(`${root}/`))) continue;
    const generation = bundleGenerationId(dirname(argv[0] as string));
    if (generation !== undefined) generations.add(generation);
  }
  // 全実行を見る。異なる generation が混在した判定は、どれか 1 つの generation の判定ではない。
  if (generations.size === 0) return "";
  if (generations.size === 1) return [...generations][0] as string;
  return `mixed:${[...generations].sort().join(",")}`;
}

function runNegativeControl(): SentinelProbeResult["negativeControl"] {
  const dir = mkdtempSync(join(tmpdir(), "ut-tdd-sentinel-control-"));
  const script = join(dir, "sentinel.mjs");
  const markerPath = join(dir, SENTINEL_MARKER);
  writeFileSync(script, SENTINEL_SOURCE);
  const run = spawnSync(process.execPath, [script], {
    cwd: dir,
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
  });
  const markerWritten =
    existsSync(markerPath) && readFileSync(markerPath, "utf8").includes("loaded ");
  return {
    markerPath,
    markerWritten,
    threw: run.status !== 0 && (run.stderr ?? "").includes("sentinel: development code was loaded"),
  };
}

/**
 * sentinel を置いた使い捨て consumer で、launcher を probe ごとに実起動する。
 * 判定 (終了符号 0 = allow)、marker の件数、active bundle の generation_id、陰性対照を返し、
 * probe ごとの evidence を JSONL で consumer の `.ut-tdd/state` に残す。
 */
export function probeHooksWithSentinel(
  consumerRoot: string,
  probes: readonly SentinelProbeSpec[],
): SentinelProbeResult {
  const generationId = activeGenerationId(consumerRoot);
  const evidencePath = join(consumerRoot, ...PROBE_EVIDENCE_REL.split("/"));
  mkdirSync(dirname(evidencePath), { recursive: true });
  rmSync(evidencePath, { force: true });
  const launcher = join(consumerRoot, ".ut-tdd", "bin", "ut-tdd.mjs");
  const traceDir = mkdtempSync(join(tmpdir(), "ut-tdd-probe-trace-"));
  const tracer = join(traceDir, "tracer.cjs");
  writeFileSync(
    tracer,
    `require("node:fs").appendFileSync(process.env.UT_TDD_PROBE_TRACE, JSON.stringify(process.argv.slice(1)) + "\\n");\n`,
  );
  const outcomes: SentinelProbeOutcome[] = [];
  for (const probe of probes) {
    const tracePath = join(traceDir, `trace-${outcomes.length}.log`);
    const nodeOptions = [probe.env.NODE_OPTIONS, `--require="${normalize(tracer)}"`]
      .filter((option) => option !== undefined && option !== "")
      .join(" ");
    const run = spawnSync(process.execPath, [launcher, ...probe.argv], {
      cwd: consumerRoot,
      encoding: "utf8",
      input: `${JSON.stringify(probe.stdin)}\n`,
      timeout: 120_000,
      windowsHide: true,
      env: {
        ...process.env,
        UT_TDD_SKIP_UPDATE_CHECK: "1",
        CLAUDE_PROJECT_DIR: consumerRoot,
        ...probe.env,
        NODE_OPTIONS: nodeOptions,
        UT_TDD_PROBE_TRACE: tracePath,
      },
    });
    const exitCode = run.status ?? -1;
    const outcome: SentinelProbeOutcome = {
      id: probe.id,
      exit_code: exitCode,
      decision: exitCode === 0 ? "allow" : "deny",
      generation_id: executedGenerationId(consumerRoot, tracePath),
    };
    outcomes.push(outcome);
    appendFileSync(evidencePath, `${JSON.stringify(outcome)}\n`);
  }
  rmSync(traceDir, { recursive: true, force: true });
  const markerPath = join(consumerRoot, SENTINEL_MARKER);
  const markerCount = existsSync(markerPath)
    ? readFileSync(markerPath, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "").length
    : 0;
  return {
    probes: outcomes,
    markerCount,
    activeGenerationId: generationId,
    evidencePath,
    negativeControl: runNegativeControl(),
  };
}
