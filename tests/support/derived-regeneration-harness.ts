/**
 * FR-080 / AC-096 Red tests の共通 helper。実装 module の読み込みと、結果の型の検証を持つ。
 */
import { expect } from "vitest";
import {
  type Api,
  baseFiles,
  type CliApi,
  E0,
  E0_OUT,
  type Entry,
  expectedOutput,
  type Finding,
  fakeRepo,
  type Input,
  loadIfPresent,
  makeInput,
  OUT,
  type Result,
  SRC,
  SRC_TEXT,
} from "./derived-regeneration-fixture.ts";

export const CORE_PATH = "src/derive/regenerate.ts";
export const CLI_PATH = "src/cli/regenerate.ts";
export const loadCore = () =>
  import(/* @vite-ignore */ ["..", "..", "src", "derive", "regenerate.ts"].join("/"));
export const loadCli = () =>
  import(/* @vite-ignore */ ["..", "..", "src", "cli", "regenerate.ts"].join("/"));

export async function api(): Promise<Api> {
  const mod = await loadIfPresent<Api>(CORE_PATH, loadCore);
  for (const name of [
    "planRegenerate",
    "applyRegeneratePlan",
    "checkRegeneratePlan",
    "parseDerivedMarker",
    "isDerivedFile",
    "analyzeRegenerateCiWiring",
    "exitCodeOf",
  ] as const)
    expect(mod[name], `${CORE_PATH} must export ${name}`).toBeTypeOf("function");
  return mod as Api;
}

export async function cliApi(): Promise<CliApi> {
  const mod = await loadIfPresent<CliApi>(CLI_PATH, loadCli);
  expect(mod.runRegenerateCli, `${CLI_PATH} must export runRegenerateCli`).toBeTypeOf("function");
  return mod as CliApi;
}

/** 結果の型を検証する。実装が無い・形が違う結果を「何も起きなかった」で通さない。 */
export function expectResultShape(result: Result, mode: "write" | "check"): void {
  expect(result.schema_version).toBe("regenerate-result.v1");
  expect(result.mode).toBe(mode);
  expect(Array.isArray(result.changed)).toBe(true);
  expect(Array.isArray(result.unchanged)).toBe(true);
  expect(Array.isArray(result.findings)).toBe(true);
  expect(typeof result.ok).toBe("boolean");
}

export async function check(
  files: Record<string, string>,
  registry: Entry[],
  extra: Partial<Input> = {},
) {
  const a = await api();
  const repo = fakeRepo(files);
  const plan = a.planRegenerate(makeInput(repo, registry, extra));
  const result = a.checkRegeneratePlan(plan);
  expectResultShape(result, "check");
  return { a, repo, plan, result, exit: a.exitCodeOf(result) };
}

export async function write(
  files: Record<string, string>,
  registry: Entry[],
  extra: Partial<Input> = {},
) {
  const a = await api();
  const repo = fakeRepo(files);
  const plan = a.planRegenerate(makeInput(repo, registry, extra));
  const result = a.applyRegeneratePlan(plan, repo.io);
  expectResultShape(result, "write");
  return { a, repo, plan, result, exit: a.exitCodeOf(result) };
}

export const rules = (findings: Finding[]) => findings.map((f) => f.rule);
export const withOut = (text: string, registryFiles: Record<string, string> = {}) => ({
  ...baseFiles(),
  [OUT]: text,
  ...registryFiles,
});
export const STALE_E0 = `${expectedOutput(E0, { [SRC]: SRC_TEXT }).split("\n\n")[0]}\n\n| stale |\n`;
export const withE0 = (text: string) => withOut(text, { [E0_OUT]: STALE_E0 });
