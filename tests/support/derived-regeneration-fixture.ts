/**
 * FR-080 / AC-096 の Red 用 fixture。凍結済み L6 `derived-regeneration.md` と
 * L7 `L7-derived-regeneration-test-design.md` の固定の例 F を literal で持つ。
 * 期待値は被検関数から作らない。独立の算出 (`expectedOutput`) は L6 §3 の式を fixture 側で書き直したもので、
 * 通常テストで literal の X と一致することを先に確かめる。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { headSnapshotRoot } from "./workspace-roots.ts";

export interface Entry {
  id: string;
  output: string;
  sources: string[];
  generator: string;
  format: "markdown";
  [extra: string]: unknown;
}
export interface Finding {
  rule: string;
  subject: string;
  reason?: string;
}
export interface PlanEntry {
  id: string;
  output: string;
  expected: string;
  actual: string | null;
  status: "unchanged" | "differs" | "absent" | "protected";
}
export interface Plan {
  entries: PlanEntry[];
  findings: Finding[];
  writable: boolean;
}
export interface Result {
  schema_version: string;
  mode: string;
  changed: { id: string; output: string; overwrittenManualEdit: boolean }[];
  unchanged: string[];
  findings: Finding[];
  ok: boolean;
}
export type Generator = (sources: { path: string; text: string }[]) => string;
export interface CommandSurface {
  cli: { name: string; derivedWriter: boolean }[];
  scripts: { path: string; text: string }[];
  packageScripts: Record<string, string>;
  workflows: { name: string; text: string }[];
}
export interface Input {
  registry: Entry[];
  read: (path: string) => string | null;
  generators: Record<string, Generator>;
  commandSurface: CommandSurface;
  scan: { path: string; head: string }[];
  only?: string;
}
export interface Api {
  planRegenerate: (input: Input) => Plan;
  applyRegeneratePlan: (
    plan: Plan,
    io: { writeFile: (path: string, text: string) => void },
  ) => Result;
  checkRegeneratePlan: (plan: Plan) => Result;
  parseDerivedMarker: (head: string) => unknown;
  isDerivedFile: (path: string, registry: Entry[], head: string) => boolean;
  analyzeRegenerateCiWiring: (
    workflows: { name: string; text: string }[],
    runScript: (script: string, env: Record<string, string>) => number,
  ) => { rule: string; subject: string }[];
  exitCodeOf: (result: Result) => 0 | 1;
}
export interface CliApi {
  runRegenerateCli: (
    argv: string[],
    deps: { input: Input; io: { writeFile: (path: string, text: string) => void } },
  ) => { exitCode: number; stdout: string };
}

// ---- 固定の例 F (L7 §2。literal) ----
export const SRC = "docs/acceptance.md";
export const SRC_TEXT = "AC-1 FR-1\nAC-2 FR-2\n";
export const SRC_SHA256 = "27e569eadbfeb4a02edf784370fffdf6471c7d4cc48aaf5341f8886e70d853b4";
export const OUT = "docs/trace/AC_COVERAGE.md";
export const BODY = "| AC | FR |\n|---|---|\n| AC-1 | FR-1 |\n| AC-2 | FR-2 |\n";
export const DIGEST = "335e4147e57eedbe6eb77781413cbe526f8a203117f44caf4d4a82a152093764";
export const DIGEST_GEN2 = "c6e1d9b41044c2fdfec7d6e1bd595a5640f9c920984f31ee1cce7287ffb9fa78";
export const DIGEST_PATH2 = "9771a62cbdb83b0a6fb1646c2d74a10722ab78dd69925c965dd50dc23844348d";
export const MARKER = `<!-- ut-tdd:derived v1 | id=ac-coverage | generator=ac-coverage@1 | source_digest=sha256:${DIGEST} | 編集禁止: \`ut-tdd regenerate\` で再生成する -->`;
export const X = `${MARKER}\n\n${BODY}`;
export const E1: Entry = {
  id: "ac-coverage",
  output: OUT,
  sources: [SRC],
  generator: "ac-coverage@1",
  format: "markdown",
};
export const E0_OUT = "docs/trace/E0.md";
export const E0: Entry = { ...E1, id: "e0", output: E0_OUT };

// ---- 独立の算出 (L6 §3 / §4 の式を fixture 側で書く) ----
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const lf = (text: string) => text.replace(/\r\n/g, "\n");

export function expectedDigest(generator: string, sources: Record<string, string>): string {
  const lines = Object.keys(sources)
    .sort()
    .map((path) => `${path}\t${sha(lf(sources[path] as string))}\n`)
    .join("");
  return sha(`${generator}\n${lines}`);
}

export function markerOf(entry: Entry, digest: string): string {
  return `<!-- ut-tdd:derived v1 | id=${entry.id} | generator=${entry.generator} | source_digest=sha256:${digest} | 編集禁止: \`ut-tdd regenerate\` で再生成する -->`;
}

/** 期待される output (`marker + "\n\n" + body`、body は CRLF→LF、末尾の改行を 1 つに)。 */
export function expectedOutput(
  entry: Entry,
  sources: Record<string, string>,
  body: string = acCoverageBody(Object.values(sources)),
): string {
  const normalized = `${lf(body).replace(/\n+$/, "")}\n`;
  return `${markerOf(entry, expectedDigest(entry.generator, sources))}\n\n${normalized}`;
}

// ---- fake の generator ----
export function acCoverageBody(texts: string[]): string {
  const rows: string[] = [];
  for (const text of texts)
    for (const line of lf(text).split("\n")) {
      const match = /^(AC-\d+) (FR-\d+)$/.exec(line);
      if (match) rows.push(`| ${match[1]} | ${match[2]} |`);
    }
  rows.sort(); // 入力 source の並びに依存しない (digest の順序依存は 019/029 が別に確かめる)
  return `| AC | FR |\n|---|---|\n${rows.join("\n")}${rows.length > 0 ? "\n" : ""}`;
}
export const acCoverage: Generator = (sources) => acCoverageBody(sources.map((s) => s.text));
export const GENERATORS: Record<string, Generator> = {
  "ac-coverage@1": acCoverage,
  "ac-coverage@2": acCoverage,
};

// ---- fake の repo と RegenerateIo ----
export interface FakeRepo {
  files: Record<string, string>;
  writes: { path: string; text: string }[];
  read: (path: string) => string | null;
  io: { writeFile: (path: string, text: string) => void };
}
export function fakeRepo(files: Record<string, string>): FakeRepo {
  const repo: FakeRepo = {
    files: { ...files },
    writes: [],
    read: (path) => (path in repo.files ? (repo.files[path] as string) : null),
    // writeFile 以外の操作 (git・source への別経路) を持たない。触れたら例外にする。
    io: new Proxy({} as FakeRepo["io"], {
      get(_target, prop) {
        if (prop !== "writeFile")
          throw new Error(`RegenerateIo.${String(prop)} is outside the contract`);
        return (path: string, text: string) => {
          repo.writes.push({ path, text });
          repo.files[path] = text;
        };
      },
    }),
  };
  return repo;
}

export function makeInput(repo: FakeRepo, registry: Entry[], extra: Partial<Input> = {}): Input {
  return {
    registry,
    read: repo.read,
    generators: GENERATORS,
    commandSurface: {
      cli: [
        { name: "regenerate", derivedWriter: true },
        { name: "status", derivedWriter: false },
      ],
      scripts: [],
      packageScripts: {},
      workflows: [],
    },
    scan: [],
    ...extra,
  };
}

export const baseFiles = (): Record<string, string> => ({ [SRC]: SRC_TEXT });

// ---- 実装 module の読み込み ----
/**
 * module のソースが (独立した HEAD の snapshot に) 無い間だけ空の namespace を返す。ソースが在るのに
 * 読み込めないとき (syntax error・依存の不在・top-level の throw) は例外を伝える。`it.fails` が
 * 実装の不在以外の理由で成功することは、`moduleLoadState` を使う通常テストが防ぐ。
 */
export async function loadIfPresent<T>(
  sourcePath: string,
  load: () => Promise<unknown>,
): Promise<Partial<T>> {
  if (!existsSync(join(headSnapshotRoot(), sourcePath))) return {};
  return (await load()) as Partial<T>;
}

export async function moduleLoadState(
  sourcePath: string,
  load: () => Promise<unknown>,
): Promise<"absent" | "loaded"> {
  if (!existsSync(join(headSnapshotRoot(), sourcePath))) return "absent";
  await load();
  return "loaded";
}

/** 027 の本番相当の runScript: 実際の bash を GitHub Actions の既定 (`bash -e`) で起動する (L6 §6.1)。env は渡したものだけ (PATH を除く)。 */
export function bashRunScript(script: string, env: Record<string, string>): number {
  const run = spawnSync("bash", ["-e", "-c", script], {
    env: { PATH: process.env.PATH ?? "", ...env },
    encoding: "utf8",
    windowsHide: true,
  });
  return run.status ?? 1;
}

// ---- 027 の workflow fixture ----
export interface WorkflowOptions {
  step?: string;
  stepExtra?: string;
  jobExtra?: string;
  needs?: string[];
  aggregateEnv?: string[];
  aggregateRun?: string;
  envPlacement?: "step" | "job";
  extraJobs?: string;
}
export function workflowYaml(options: WorkflowOptions = {}): string {
  const step = options.step ?? "ut-tdd regenerate --check";
  const needs = (options.needs ?? ["classify", "regen-check"]).join(", ");
  const env = options.aggregateEnv ?? [
    `CLASSIFY_RESULT: \${{ needs.classify.result }}`,
    `REGEN_RESULT: \${{ needs.regen-check.result }}`,
  ];
  const run =
    options.aggregateRun ??
    'test "$CLASSIFY_RESULT" = "success" && test "$REGEN_RESULT" = "success"';
  const envBlock = (indent: string) =>
    `${indent}env:\n${env.map((line) => `${indent}  ${line}`).join("\n")}\n`;
  const regenJobs =
    options.extraJobs ??
    `  regen-check:
    runs-on: ubuntu-latest
${options.jobExtra ? `    ${options.jobExtra}\n` : ""}    steps:
      - ${options.stepExtra ? `${options.stepExtra}\n        ` : ""}run: ${step}
`;
  const stepEnv = options.envPlacement === "job" ? "" : envBlock("        ");
  const jobEnv = options.envPlacement === "job" ? envBlock("    ") : "";
  return `name: harness-check
on: [pull_request]
jobs:
  classify:
    runs-on: ubuntu-latest
    steps:
      - run: echo classify
${regenJobs}  harness-check:
    needs: [${needs}]
    if: \${{ always() }}
    runs-on: ubuntu-latest
${jobEnv}    steps:
      - ${stepEnv ? `${stepEnv.trimStart()}        ` : ""}run: ${run}
`;
}
