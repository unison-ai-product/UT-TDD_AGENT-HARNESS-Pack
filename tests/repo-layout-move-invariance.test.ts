/**
 * #2237 移動前の互換: dev/tests/support/repo-layout.ts と、それを使う call site が配置移動の前後で
 * 同じ src の module を指すことを、実 codemod (scan → plan → buildRestructureCommit) で確かめる。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { listTreeFiles, readBlobs } from "../src/restructure/git-tree.ts";
import { prepareCandidateFinder } from "../src/restructure/reference-candidates.ts";
import { buildRestructureCommit } from "../src/restructure/reference-codemod.ts";
import { planReferenceRewrites } from "../src/restructure/reference-rewrite.ts";
import { type MoveEntry, scanReferences } from "../src/restructure/reference-scan.ts";
import { HELPER_PATH } from "./support/repo-layout.ts";
import { removeTestTree } from "./support/temp-tree.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

/** test tree の root 相対の置き場。helper の置き場から導くので、この file 自体も移動後に正しい。 */
const TREE = posix.dirname(posix.dirname(HELPER_PATH));
const MARKER = "src/fixture/repo-layout-marker.ts";
const CONSUMER = `${TREE}/repo-layout-consumer.ts`;

const VARIANTS: Array<{ name: string; moves: MoveEntry[] }> = [
  { name: "test tree only (production table)", moves: [move(TREE)] },
  { name: "test tree and src", moves: [move(TREE), move("src")] },
];

/** 移動前の call site (#2237 の対象) と、移動後も root 相対で解決される logical path。 */
const SITES: Array<{ file: string; targets: string[]; synthetic?: string[] }> = [
  { file: "dev/tests/raci-table-lint-red.test.ts", targets: ["src/lint/raci-table.ts"] },
  {
    file: "dev/tests/support/release-harness-development-red-oracles.ts",
    targets: ["src/setup/release-harness-development.ts"],
  },
  {
    file: "dev/tests/snapshot-runner-lifecycle.test.ts",
    targets: ["src/runtime/snapshot-run-lease.ts"],
  },
  { file: "dev/tests/target-placement-registry.test.ts", targets: ["`src/restructure/"] },
  {
    file: "dev/tests/projection-rebuild-equivalence-red.test.ts",
    targets: ["src/state-db/projection-rebuild-comparison.ts"],
  },
  {
    file: "dev/tests/projection-rebuild-equivalence-coverage-red.test.ts",
    targets: ["src/state-db/projection-rebuild-comparison.ts"],
  },
  { file: "dev/tests/placement-hook-integration.test.ts", targets: [] },
  { file: "dev/tests/provider-command-resolution.test.ts", targets: [] },
  { file: "dev/tests/ac082-transition-red.test.ts", targets: ["src/lint/ac082-transition.ts"] },
  { file: "dev/tests/ac082-vocabulary-red.test.ts", targets: ["src/lint/ac082-vocabulary.ts"] },
  {
    file: "dev/tests/describe-issue-384-first-red-worktree-reap-safety-preconditions.test.ts",
    targets: ["src/runtime/worktree-retention/domain/index.ts"],
  },
  {
    file: "dev/tests/worktree-retention-red.test.ts",
    targets: ["src/runtime/worktree-retention/application/index.ts"],
  },
  {
    file: "dev/tests/support/layer-registry-fixture.ts",
    targets: [
      "src/vmodel-contract/application/layer-registry.ts",
      "src/vmodel-contract/adapters/layer-registry-loader.ts",
      "src/doctor/process-quality.ts",
    ],
  },
  {
    file: "dev/tests/support/process-reap-fixture.ts",
    targets: [
      "src/runtime/process-reap.ts",
      "src/runtime/process-reap-apply.ts",
      "src/runtime/process-registry.ts",
      "src/runtime/process-port.ts",
      "src/cli/reap.ts",
    ],
  },
  { file: "dev/tests/support/placement-guard-fixtures.ts", targets: ["`src/placement/"] },
  { file: "dev/tests/autofix-red.test.ts", targets: ["src/lint/autofix.ts"] },
  {
    file: "dev/tests/design-freeze-owner-red.test.ts",
    targets: ["src/github/design-freeze-owner.ts"],
  },
  { file: "dev/tests/review-status.test.ts", targets: ["src/feedback/review-status.ts"] },
  {
    file: "dev/tests/support/ci-aggregate-attempt-resolution-fixture.ts",
    targets: ["src/github/ci-aggregate-attempt-resolution.ts"],
  },
  {
    file: "dev/tests/support/restructure-tree-hash-fixture.ts",
    targets: ["src/restructure/tree-hash.ts"],
  },
  {
    file: "dev/tests/windows-hide-default.test.ts",
    targets: ["src/runtime/windows-hide.ts", "src/doctor/windows-hide.ts"],
    // entrySource が合成 fixture の file (.claude/hooks 等) に書く import 文。test file 起点ではない。
    synthetic: ['? "../../src/runtime/windows-hide.ts"', ': "../src/runtime/windows-hide.ts";'],
  },
];

/** 移動後の配置では codemod が書き換えない、test file 起点の相対 src 参照 (import 文の literal 以外)。 */
const UNREWRITTEN_SRC_SPEC =
  /(?<!(?:import\(|from |import |require\()\s*)["'`](?:\.\.\/)+src\/|["']\.\.["'],\s*["']src["']|\(testPath\),\s*["']\.\.["']/;
const HELPER_CALL = /importRepoModule|specifierFrom|repoRootFrom|_PATH = "|Path = "|PATH = "/;

function move(from: string): MoveEntry {
  return { from, to: `moved/${from}`, kind: "dir" };
}

function git(dir: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", dir, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).toString("utf8");
}

function write(dir: string, path: string, content: string): void {
  const target = join(dir, ...path.split("/"));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
}

function mapped(path: string, moves: readonly MoveEntry[]): string {
  const hit = moves.find((entry) => path === entry.from || path.startsWith(`${entry.from}/`));
  return hit ? `${hit.to}${path.slice(hit.from.length)}` : path;
}

/** 実 codemod で fixture の commit を作り、移動後の tree を output に書き出す。 */
function runCodemod(repo: string, output: string, moves: readonly MoveEntry[]): void {
  const baseCommit = git(repo, ["rev-parse", "HEAD"]).trim();
  const scan = scanReferences({ repo, baseCommit, moves });
  const planned = planReferenceRewrites({
    hits: scan.hits.map((hit) => ({ ...hit, replacement: "" })),
    moves,
    resolutions: [],
  });
  if (!planned.ok) throw new Error(`codemod needs a resolution table: ${JSON.stringify(planned)}`);
  const replacement = new Map(
    planned.edits.map((edit) => [`${edit.file}\0${edit.offset}`, edit.replacement] as const),
  );
  const entries = listTreeFiles(repo, baseCommit);
  const result = buildRestructureCommit({
    repo,
    baseCommit,
    codemodCommit: baseCommit,
    moveTablePath: "moves.json",
    moveTableSha256: "a".repeat(64),
    moves,
    baseEntries: entries,
    baseBlobs: readBlobs(repo, entries),
    hits: scan.hits.map((hit) => ({
      ...hit,
      replacement: replacement.get(`${hit.file}\0${hit.offset}`) ?? "",
    })),
    counts: scan.summary,
    resolutionTables: [],
    normalizePath: (path) => path.toLowerCase(),
    commitMessage: "repo-layout move fixture",
  });
  if (!result.ok) throw new Error(JSON.stringify(result.report));
  const moved = listTreeFiles(repo, result.commitOid);
  const blobs = readBlobs(repo, moved);
  for (const entry of moved) {
    const blob = blobs.get(entry.oid);
    if (!blob) throw new Error(`blob missing: ${entry.path}`);
    const target = join(output, ...entry.path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, blob);
  }
}

type Consumer = {
  load: () => Promise<{ marker: string }>;
  spec: string;
  rootOf: (abs: string) => string;
  self: string;
};

describe("#2237 repo-layout helper is move-invariant", () => {
  it.each(VARIANTS)("resolves the same src module before and after the codemod ($name)", async ({
    moves,
  }) => {
    const helperSource = readFileSync(join(headSnapshotRoot(), HELPER_PATH), "utf8");
    const repo = mkdtempSync(join(tmpdir(), "ut-tdd-repo-layout-move-"));
    const output = mkdtempSync(join(tmpdir(), "ut-tdd-repo-layout-move-out-"));
    try {
      write(repo, HELPER_PATH, helperSource);
      write(repo, MARKER, 'export const marker = "repo-layout-marker";\n');
      write(
        repo,
        CONSUMER,
        [
          'import { importRepoModule, repoRootFrom, specifierFrom } from "./support/repo-layout.ts";',
          `const SELF_PATH = "${CONSUMER}";`,
          `export const load = () => importRepoModule("${MARKER}");`,
          `export const spec = specifierFrom(SELF_PATH, "${MARKER}");`,
          "export const rootOf = (abs: string) => repoRootFrom(abs, SELF_PATH);",
          "export const self = SELF_PATH;",
          "",
        ].join("\n"),
      );
      git(repo, ["init", "--quiet"]);
      git(repo, ["config", "user.name", "Fixture"]);
      git(repo, ["config", "user.email", "fixture@example.invalid"]);
      git(repo, ["add", "."]);
      git(repo, ["commit", "--quiet", "-m", "repo-layout fixture base"]);
      runCodemod(repo, output, moves);

      for (const [base, consumer] of [
        [repo, CONSUMER],
        [output, mapped(CONSUMER, moves)],
      ] as const) {
        const markerPath = base === repo ? MARKER : mapped(MARKER, moves);
        const consumerFile = join(base, ...consumer.split("/"));
        expect(existsSync(consumerFile)).toBe(true);
        const mod = (await import(pathToFileURL(consumerFile).href)) as Consumer;
        expect(mod.self).toBe(consumer);
        expect(posix.join(posix.dirname(consumer), mod.spec)).toBe(markerPath);
        expect((await mod.load()).marker).toBe("repo-layout-marker");
        expect(mod.rootOf(consumerFile)).toBe(base.replaceAll("\\", "/"));
        expect(() => mod.rootOf(join(base, "elsewhere.ts"))).toThrow(/does not end with/);
      }
    } finally {
      removeTestTree(repo);
      removeTestTree(output);
    }
  }, 90_000);

  it("leaves no codemod-invisible relative src specifier and no stop on the changed call sites", () => {
    const snapshot = headSnapshotRoot();
    const finder = prepareCandidateFinder([move(TREE)]);
    const files = new Set([HELPER_PATH, ...SITES.map((site) => site.file)]);
    const dirs = new Set([...files].map((file) => posix.dirname(file)));
    const index = { files, dirs };
    for (const site of SITES) {
      const source = readFileSync(join(snapshot, site.file), "utf8");
      for (const target of site.targets) expect(source, site.file).toContain(target);
      const lines = source.split("\n");
      // 整形で import( と literal が別の行に分かれても見分けられるよう、file 全体で照合する。
      for (const match of source.matchAll(new RegExp(UNREWRITTEN_SRC_SPEC.source, "g"))) {
        const number = source.slice(0, match.index).split("\n").length;
        const line = lines[number - 1] ?? "";
        const synthetic = site.synthetic?.some((text) => line.trim().endsWith(text)) ?? false;
        expect(synthetic, `${site.file}:${number}: ${line}`).toBe(true);
      }
      for (const [number, line] of lines.entries()) {
        if (!HELPER_CALL.test(line)) continue;
        for (const candidate of finder(line, site.file, index)) {
          expect(["path", "relative"], `${site.file}:${number + 1}: ${line}`).toContain(
            candidate.kind,
          );
        }
      }
    }
  });
});
