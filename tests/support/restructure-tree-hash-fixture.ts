// Issue #2238 / L7-restructure-tree-hash-test-design の Red 用 fixture。
// 期待値は fixture の内容から git の object コマンド (hash-object / update-index / write-tree) だけで
// 独立に組み立てる。実装 (src/restructure/tree-hash.ts) は未実装で、契約候補の関数を `api(t)` で呼ぶ。
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOOKKEEPING_PATHS } from "../../src/github/design-protection-restructure-inputs.ts";
import type { TestCodemodPort } from "../../src/restructure/tree-hash-types.ts";
import type { RedContext } from "./red-pair.ts";
import { importRepoModule } from "./repo-layout.ts";

export type Mode = "100644" | "100755" | "120000" | "160000";
export interface FileSpec {
  mode?: Mode;
  content: string | Buffer;
}
export type Files = Record<string, FileSpec>;
export interface Move {
  from: string;
  to: string;
  kind: "file" | "dir";
}
export interface MoveTableInput {
  path: string;
  sha256: string;
  doc: { base_commit: string; moves: Move[] };
}
export interface Scenario {
  repo: GitRepo;
  base: string;
  codemodCommit: string;
  /** T0 から分岐した trusted-main 候補。trusted fixture では refs/remotes/origin/main を指す。 */
  trustedBase?: string;
  bookkeepingPaths: readonly string[];
  files: Files;
  moves: Move[];
  moveTable: MoveTableInput;
  rewrites: Record<string, string>;
  expectedFiles: Files;
  expectedTree: string;
  /** 期待 tree の file 群に変異を加え、base の子孫の commit を作る (exact head)。 */
  head(mutate?: (files: Files) => void, parent?: string): string;
}

export const MOVE_TABLE_PATH =
  "docs/governance/candidates/v4-roadmap/migration/move-table-rehearsal-canary16.json";
export const RESOLUTION_PATH =
  "docs/governance/candidates/v4-roadmap/migration/resolution-rehearsal-canary16.json";
export const SHA40 = /^[0-9a-f]{40}$/;
const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

export class GitRepo {
  readonly dir: string;
  private counter = 0;
  constructor(dir: string) {
    this.dir = dir;
  }
  static init(extra: string[] = [], parentDir = tmpdir()): GitRepo {
    const dir = mkdtempSync(join(parentDir, "rtreehash-"));
    const r = spawnSync("git", ["init", "-q", ...extra, dir], {
      env: { ...process.env, ...GIT_ENV },
    });
    if (r.status !== 0) throw new Error(`git init failed: ${String(r.stderr)}`);
    return new GitRepo(dir);
  }
  git(args: string[], input?: Buffer | string, env: Record<string, string> = {}): string {
    const r = spawnSync("git", args, {
      cwd: this.dir,
      input,
      env: { ...process.env, ...GIT_ENV, ...env },
    });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${String(r.stderr)}`);
    return String(r.stdout).trim();
  }
  private readonly blobShas = new Map<string, string>();
  /** 同じ内容の blob は repo ごとに 1 回だけ書く (base / codemod / expected / head の tree で再利用)。 */
  blob(content: string | Buffer): string {
    const key = Buffer.from(content).toString("base64");
    const known = this.blobShas.get(key);
    if (known) return known;
    const sha = this.git(["hash-object", "-w", "--no-filters", "--stdin"], content);
    this.blobShas.set(key, sha);
    return sha;
  }
  /** 一時 index だけで tree を作る (`git add` は使わない)。 */
  tree(files: Files): string {
    const index = join(mkdtempSync(join(tmpdir(), "rtreehash-idx-")), "index");
    try {
      const lines = Object.keys(files)
        .sort()
        .map((path) => {
          const spec = files[path] as FileSpec;
          const mode = spec.mode ?? "100644";
          const sha = mode === "160000" ? "1".repeat(40) : this.blob(spec.content);
          return `${mode} ${sha}\t${path}`;
        });
      this.git(["update-index", "--add", "--index-info"], `${lines.join("\n")}\n`, {
        GIT_INDEX_FILE: index,
      });
      return this.git(["write-tree"], undefined, { GIT_INDEX_FILE: index });
    } finally {
      rmSync(join(index, ".."), { recursive: true, force: true });
    }
  }
  commit(tree: string, parents: string[], message = "fixture"): string {
    this.counter += 1;
    const args = ["commit-tree", tree, "-m", message];
    for (const p of parents) args.push("-p", p);
    const stamp = `${1_700_000_000 + this.counter} +0000`;
    return this.git(args, undefined, { GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp });
  }
  updateRef(ref: string, oid: string): void {
    this.git(["update-ref", ref, oid]);
  }
  ls(treeish: string): Record<string, { mode: string; sha: string }> {
    const out: Record<string, { mode: string; sha: string }> = {};
    for (const line of this.git(["ls-tree", "-r", treeish]).split("\n")) {
      const m = /^(\d+) \w+ ([0-9a-f]+)\t(.*)$/.exec(line);
      if (m) out[m[3] as string] = { mode: m[1] as string, sha: m[2] as string };
    }
    return out;
  }
  catBlob(sha: string): Buffer {
    const r = spawnSync("git", ["cat-file", "blob", sha], {
      cwd: this.dir,
      env: { ...process.env, ...GIT_ENV },
    });
    return r.stdout;
  }
  cleanup(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

export function baseFiles(): Files {
  return {
    "README.md": { content: "# repo\n" },
    "src/a.ts": { content: 'import "./b.ts";\n' },
    "src/b.ts": { content: "export const b = 1;\n" },
    "docs/x.md": { content: "see src/a.ts\n" },
    "docs/y.md": { content: "plain\n" },
    "dev/scripts/run.ps1": { content: "Write-Host 'hi'\r\nexit 0\r\n" },
    "bin/tool.sh": { mode: "100755", content: "#!/bin/sh\necho tool\n" },
    "docs/archive/old.md": { content: "archived\n" },
    ".ut-tdd/audit/log.jsonl": { content: '{"a":1}\n' },
    ".gitattributes": { content: "* text=auto eol=lf\n*.ps1 text eol=crlf\n" },
  };
}

export const DEFAULT_MOVES: Move[] = [
  { from: "docs/x.md", to: "docs/guide/x.md", kind: "file" },
  { from: "src", to: "lib", kind: "dir" },
];
export const DEFAULT_REWRITES: Record<string, string> = {
  "lib/a.ts": 'import "./b.ts"; // moved\n',
};

export function applyMoves(files: Files, moves: Move[], rewrites: Record<string, string>): Files {
  const out: Files = {};
  for (const [path, spec] of Object.entries(files)) {
    let target = path;
    for (const mv of moves) {
      if (mv.kind === "file" && path === mv.from) target = mv.to;
      if (mv.kind === "dir" && path.startsWith(`${mv.from}/`))
        target = mv.to + path.slice(mv.from.length);
    }
    out[target] = { ...spec };
  }
  for (const [path, content] of Object.entries(rewrites)) {
    const prev = out[path];
    if (!prev) throw new Error(`rewrite target missing: ${path}`);
    out[path] = { ...prev, content };
  }
  return out;
}

export function scenario(
  opts: {
    files?: Files;
    moves?: Move[];
    rewrites?: Record<string, string>;
    repo?: GitRepo;
    trustedBaseline?: boolean;
  } = {},
): Scenario {
  const repo = opts.repo ?? GitRepo.init();
  const bookkeepingPaths = BOOKKEEPING_PATHS;
  const files: Files = {
    ...(opts.files ?? baseFiles()),
    ...(opts.trustedBaseline
      ? Object.fromEntries(bookkeepingPaths.map((path) => [path, { content: `T0 ${path}\n` }]))
      : {}),
  };
  const moves = opts.moves ?? DEFAULT_MOVES;
  const rewrites = opts.rewrites ?? DEFAULT_REWRITES;
  const base = repo.commit(repo.tree(files), []);
  const doc = { schema_version: 1, base_commit: base, moves };
  const docText = `${JSON.stringify(doc, null, 2)}\n`;
  const moveTable: MoveTableInput = {
    path: MOVE_TABLE_PATH,
    sha256: createHash("sha256").update(docText).digest("hex"),
    doc,
  };
  const codemodFiles: Files = {
    ...files,
    ...(opts.trustedBaseline
      ? Object.fromEntries(bookkeepingPaths.map((path) => [path, { content: `B ${path}\n` }]))
      : {}),
    [MOVE_TABLE_PATH]: { content: docText },
    [RESOLUTION_PATH]: { content: "{}\n" },
    "tools/codemod.txt": { content: "codemod implementation placeholder\n" },
  };
  const codemodCommit = repo.commit(repo.tree(codemodFiles), [base], "codemod");
  if (opts.trustedBaseline) repo.updateRef("refs/remotes/origin/main", codemodCommit);
  const trustedFiles = opts.trustedBaseline
    ? {
        ...files,
        ...Object.fromEntries(bookkeepingPaths.map((path) => [path, { content: `B ${path}\n` }])),
      }
    : files;
  const expectedFiles = applyMoves(trustedFiles, moves, rewrites);
  const expectedTree = repo.tree(expectedFiles);
  return {
    repo,
    base,
    codemodCommit,
    ...(opts.trustedBaseline ? { trustedBase: codemodCommit } : {}),
    bookkeepingPaths,
    files,
    moves,
    moveTable,
    rewrites,
    expectedFiles,
    expectedTree,
    head(mutate, parent = codemodCommit) {
      const copy: Files = {};
      for (const [k, v] of Object.entries(expectedFiles)) copy[k] = { ...v };
      mutate?.(copy);
      return repo.commit(repo.tree(copy), [parent], "exact head");
    },
  };
}

export function verifyInput(s: Scenario, exactHead: string, extra: Record<string, unknown> = {}) {
  const workRoot = mkdtempSync(join(tmpdir(), "rtreehash-work-"));
  return {
    repoDir: s.repo.dir,
    baseCommit: s.base,
    codemodCommit: s.codemodCommit,
    exactHead,
    moveTable: s.moveTable,
    testCodemodPort: {
      run: ({ repoDir }: Parameters<TestCodemodPort["run"]>[0]) => ({
        expectedTree: new GitRepo(repoDir).tree(s.expectedFiles),
        rewrittenFiles: Object.keys(s.rewrites),
        report: { test_fixture: true },
      }),
    },
    workRoot,
    ...extra,
  };
}

export function treeEntries(s: Scenario, treeOid: string): Map<string, Record<string, unknown>> {
  return new Map(
    Object.entries(s.repo.ls(treeOid)).map(([path, entry]) => [
      path,
      {
        mode: entry.mode,
        type: entry.mode === "160000" ? "commit" : "blob",
        oid: entry.sha,
        path,
        pathBytes: Buffer.from(path),
      },
    ]),
  );
}

export function trustedInput(
  s: Scenario,
  exactHead: string,
  calls: Record<string, unknown>[] = [],
  extra: Record<string, unknown> = {},
  mutateTrustedResult: (result: Record<string, unknown>) => Record<string, unknown> = (result) =>
    result,
): Record<string, unknown> {
  if (!s.trustedBase) throw new Error("trusted baseline fixture required");
  const bookkeeping = Object.fromEntries(
    s.bookkeepingPaths.map((path) => [path, { content: `B ${path}\n` }]),
  );
  const effectiveTreeOid = s.repo.tree({ ...s.files, ...bookkeeping });
  return verifyInput(s, exactHead, {
    trustedBase: s.trustedBase,
    trustedExpectedTree: (input: Record<string, unknown>) => {
      calls.push(input);
      return mutateTrustedResult({
        ok: true,
        trustedBase: s.trustedBase,
        t0Commit: s.base,
        effectiveTreeOid,
        overlaidPaths: s.bookkeepingPaths,
        treeOid: s.expectedTree,
        treeEntries: treeEntries(s, s.expectedTree),
        effectiveTreeEntries: treeEntries(s, effectiveTreeOid),
        report: {
          base_commit: s.base,
          tree_oid: s.expectedTree,
          effective_tree: effectiveTreeOid,
          comparison_commit: { parent: s.base, tree: s.expectedTree, verified: true },
        },
      });
    },
    ...extra,
  });
}

export function writeUntracked(dir: string, rel: string, content = "x\n"): void {
  const full = join(dir, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

// ---- 契約候補 API (L6 §11)。未実装なので module が無い間は Red では throw、対の `it` では no-op。 ----
// 戻り値の型は L6 §6 (失敗の分類・不一致の分類) と §8 (記録の形) から導き、L6 が決めない部分
// (関数の戻りの外殻) は consumer の読み方に合わせる。実装が無いので、実体の形はここで固定しない。
export type Exit = 0 | 1 | 2 | 3 | 4;
export type Verdict = "success" | "partial" | "failure";
export type CheckStatus = "pass" | "fail" | "not_run";

/** L6 §6 の失敗の分類 (`codemod_stopped` を含む)。 */
export interface TreeHashFailure {
  exit: Exit;
  classification: string;
  /** `table_invalid` のとき、外れた RP §4.1 の規則の番号 (1〜7)。 */
  rule: number;
  ok: boolean;
  missing: string[];
}

/** L6 §6 の不一致の差分 1 件。 */
export interface MismatchEntry {
  path: string;
  classification: string;
  role?: string;
  mode_also_differs?: boolean;
  eol_only?: boolean;
  /** 規則 3a〜3c の内容の差分 (unified diff)。consumer は `@@` で始まる hunk を読む。 */
  diff?: string;
  expected?: { mode: string; blob: string } | null;
  actual?: { mode: string; blob: string } | null;
}

export interface MismatchReport {
  counts: Record<string, number>;
  entries: MismatchEntry[];
}

/** L6 §8 の `result` 文書。 */
export interface VerificationResult {
  inputs: {
    base_commit: string;
    move_table: { path: string; sha256: string };
    resolution_table: { path: string; sha256: string };
    codemod_commit: string;
    exact_head: string;
    object_format: string;
  };
  expected_tree: string;
  actual_tree: string;
  match: boolean;
  rerun_expected_tree: string;
  rerun_diff: number;
  mismatch: MismatchReport;
}

/** L6 §8 の記録。 */
export interface VerificationRecord {
  schema_version: number;
  kind: string;
  result: VerificationResult;
  result_sha256: string;
  environments: EnvEvidence[];
  independent_checks: Record<string, CheckStatus>;
  verdict: Verdict;
}

/** 各関数の戻りの外殻。どの関数がどの欄を埋めるかは L6 §11 の post に従い、埋めない欄は未定義になる。 */
export interface TreeHashOutcome extends TreeHashFailure {
  result: VerificationResult;
  record: VerificationRecord;
  verdict: Verdict;
  environments: EnvEvidence[];
  result_sha256: string;
  /** 人が読む報告。原因の切り分け (L6 §6 の「原因の切り分け」) を `causeCandidates` に持つ。 */
  report: { counts: Record<string, number>; causeCandidates: string[] };
  stderr: string;
  text: string;
  json: string;
  checkoutPath: string;
  checkoutExistedDuringRun: boolean;
  tempIndexPath: string;
  codemodGeneratedCommit: string;
  codemodClassification: string;
  environment: EnvEvidence;
  inputs: VerificationResult["inputs"];
}

export interface TreeHashApi {
  checkVerificationInputs(input: Record<string, unknown>): TreeHashOutcome;
  computeExpectedTree(input: Record<string, unknown>): TreeHashOutcome;
  verifyDeterminism(input: Record<string, unknown>): TreeHashOutcome;
  classifyTreeMismatch(input: Record<string, unknown>): TreeHashOutcome;
  buildVerificationRecord(input: Record<string, unknown>): TreeHashOutcome;
  /** `ut-tdd restructure verify` 相当の通し実行 (手順 1〜8)。 */
  runVerification(input: Record<string, unknown>): TreeHashOutcome;
}

const MODULE_PATH = "src/restructure/tree-hash.ts";
const loaded: Record<string, (input: Record<string, unknown>) => unknown> | null =
  await importRepoModule(MODULE_PATH).then(
    (m) => m as Record<string, (input: Record<string, unknown>) => unknown>,
    () => null,
  );

const noop: unknown = new Proxy(() => noop, { get: () => noop, apply: () => noop });

export function api(t: RedContext): TreeHashApi {
  return new Proxy({} as TreeHashApi, {
    get: (_target, name: string) => (input: Record<string, unknown>) => {
      if (t.mode === "pair") return noop;
      const fn = loaded?.[name];
      if (typeof fn !== "function") {
        throw new Error(`not implemented: src/restructure/tree-hash.ts#${name}`);
      }
      return fn(input);
    },
  });
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** 正規 JSON (key は辞書順、LF、末尾に改行 1 つ)。 */
export function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.keys(v as object)
          .sort()
          .map((k) => [k, sort((v as Record<string, unknown>)[k])]),
      );
    }
    return v;
  };
  return `${JSON.stringify(sort(value), null, 2)}\n`;
}

export interface EnvEvidence {
  os: string;
  git: string;
  node: string;
  autocrlf: string;
  result_sha256: string;
  status_porcelain_empty: boolean;
}

/** 環境ごとの実行 1 回の出力 (result 文書 + 環境の証跡) を、fixture から独立に作る。 */
export function fakeRun(
  s: Scenario,
  overrides: { result?: Record<string, unknown>; env?: Partial<EnvEvidence> } = {},
) {
  const result = {
    inputs: {
      base_commit: s.base,
      move_table: { path: MOVE_TABLE_PATH, sha256: s.moveTable.sha256 },
      resolution_table: { path: RESOLUTION_PATH, sha256: sha256("{}\n") },
      codemod_commit: s.codemodCommit,
      exact_head: s.codemodCommit,
      object_format: "sha1",
      ...(s.trustedBase
        ? {
            trusted_base: s.trustedBase,
            effective_tree: s.repo.git(["rev-parse", `${s.trustedBase}^{tree}`]),
            overlaid_paths: [...s.bookkeepingPaths],
          }
        : {}),
    },
    expected_tree: s.expectedTree,
    actual_tree: s.expectedTree,
    match: true,
    rerun_expected_tree: s.expectedTree,
    rerun_diff: 0,
    mismatch: { counts: {}, entries: [] },
    ...overrides.result,
  };
  const environment: EnvEvidence = {
    os: "linux",
    git: "2.45.0",
    node: "22.0.0",
    autocrlf: "false",
    result_sha256: sha256(canonicalJson(result)),
    status_porcelain_empty: true,
    ...overrides.env,
  };
  return { result, environment };
}

/** 実装の戻り値を文字列として読む (対の `it` の no-op 値や未定義は空文字にする)。 */
export function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** tree が SHA のときだけ一覧を返す (対の `it` では空)。 */
export function lsOf(repo: GitRepo, tree: unknown): Record<string, { mode: string; sha: string }> {
  return SHA40.test(str(tree)) ? repo.ls(str(tree)) : {};
}
