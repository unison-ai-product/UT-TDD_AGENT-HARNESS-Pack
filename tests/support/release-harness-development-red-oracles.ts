/** issue #2117 Red の共有 oracle helper (実装に依存しない)。契約は test file の冒頭を参照。 */
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { expect } from "vitest";
import { loadIfPresent } from "./human-free-acceptance-fixtures.ts";
import {
  editPayload,
  type HookConfig,
  LAUNCHER_REL,
  MARKER,
  runLauncher,
  writeFile,
} from "./release-harness-development-red-fixture.ts";
import { specifierFrom } from "./repo-layout.ts";

export type Finding = { path: string; command: string };
export type ProbeSpec = {
  id: string;
  argv: string[];
  stdin: unknown;
  /** probe は、この env を launcher の起動にそのまま渡す。 */
  env: Record<string, string>;
};
export type ProbeOutcome = {
  id: string;
  exit_code: number;
  decision: "allow" | "deny";
  generation_id: string;
};
export type ProbeResult = {
  probes: ProbeOutcome[];
  markerCount: number;
  activeGenerationId: string;
  evidencePath: string;
  negativeControl: { markerPath: string; markerWritten: boolean; threw: boolean };
};
export type Mod = {
  assertHooksResolveToLauncher?: (hookConfigs: HookConfig[], launcherPath: string) => Finding[];
  probeHooksWithSentinel?: (consumerRoot: string, probes: ProbeSpec[]) => ProbeResult;
};

export const MODULE_PATH = "src/setup/release-harness-development.ts";
const SELF_PATH = "dev/tests/support/release-harness-development-red-oracles.ts";
export const MODULE_SPEC = specifierFrom(SELF_PATH, MODULE_PATH);
/** MODULE_SPEC をこの file から解決した path (import の不整合を、module が無い間も検出する)。 */
export const MODULE_SPEC_RESOLVED = posix.resolve("/repo", posix.dirname(SELF_PATH), MODULE_SPEC);
export const loadModule = () => import("../../src/setup/release-harness-development.ts");
const load = () => loadIfPresent<Mod>(MODULE_PATH, loadModule);
export const HEAVY_TEST_MS = 240_000;

export async function assertStatic(configs: HookConfig[]): Promise<Finding[]> {
  const mod = await load();
  expect(mod.assertHooksResolveToLauncher).toBeTypeOf("function");
  return (mod.assertHooksResolveToLauncher as NonNullable<Mod["assertHooksResolveToLauncher"]>)(
    configs,
    LAUNCHER_REL,
  );
}

export async function probe(root: string, probes: ProbeSpec[]): Promise<ProbeResult> {
  const mod = await load();
  expect(mod.probeHooksWithSentinel).toBeTypeOf("function");
  return (mod.probeHooksWithSentinel as NonNullable<Mod["probeHooksWithSentinel"]>)(root, probes);
}

export function makeSpy(dir: string, tag: string): { env: Record<string, string>; log: string } {
  const spyPath = join(dir, `spy-${tag}.cjs`);
  const log = join(dir, `spawn-${tag}.log`);
  writeFile(
    dir,
    `spy-${tag}.cjs`,
    `require("node:fs").appendFileSync(process.env.RELDEV_SPAWN_LOG, JSON.stringify(process.argv.slice(1)) + "\\n");\n`,
  );
  const required = spyPath.replaceAll("\\", "/");
  return { env: { NODE_OPTIONS: `--require=${required}`, RELDEV_SPAWN_LOG: log }, log };
}

export function launches(log: string): string[][] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as string[]);
}

/** 各 probe に結び付いた実起動: launcher を、その probe の argv で起動した記録が在る。 */
export function expectEachProbeLaunched(log: string, specs: ProbeSpec[]): void {
  const all = launches(log);
  for (const spec of specs) {
    const hit = all.find(
      (argv) =>
        argv[0]?.replaceAll("\\", "/").endsWith(LAUNCHER_REL) &&
        JSON.stringify(argv.slice(1)) === JSON.stringify(spec.argv),
    );
    expect(hit, `launcher launch for probe ${spec.id}`).toBeDefined();
  }
}

export function probeSpecs(
  root: string,
  sessionPrefix: string,
  env: Record<string, string> = {},
): ProbeSpec[] {
  return [
    {
      id: "hook-allow",
      argv: ["hook", "post-tool-use"],
      env,
      stdin: {
        session_id: `${sessionPrefix}-hook`,
        tool_name: "Read",
        tool_input: { file_path: join(root, "README.md") },
      },
    },
    {
      id: "guard-deny",
      argv: ["hook", "agent-guard"],
      env,
      stdin: {
        session_id: `${sessionPrefix}-agent`,
        tool_name: "Agent",
        tool_input: { subagent_type: "fable", prompt: "x" },
      },
    },
    {
      id: "guard-allow",
      argv: ["hook", "work-guard"],
      env,
      stdin: editPayload(root, `${sessionPrefix}-work`),
    },
    { id: "gate", argv: ["doctor", "--setup-smoke"], stdin: {}, env },
  ];
}

/** test 自身が launcher を直接起動して測る (probe の自己申告とは独立)。 */
export function measure(root: string, specs: ProbeSpec[]): [string, number][] {
  return specs.map((spec) => [spec.id, runLauncher(root, spec.argv, spec.stdin).status ?? -1]);
}

export function markerExists(root: string): boolean {
  return existsSync(join(root, MARKER));
}

export function readEvidence(
  path: string,
): { id: string; exit_code: number; generation_id: string }[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { id: string; exit_code: number; generation_id: string });
}
