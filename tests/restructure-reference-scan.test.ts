import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listTreeFiles, readBlobs } from "../src/restructure/git-tree.ts";
import {
  candidatesForLine,
  prepareCandidateFinder,
} from "../src/restructure/reference-candidates.ts";
import { scanReferences } from "../src/restructure/reference-scan.ts";

import { headSnapshotRoot } from "./support/workspace-roots.ts";

const snapshotRoot = headSnapshotRoot();
const roots: string[] = [];

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "UT-TDD fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "UT-TDD fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
    windowsHide: true,
  }).trim();
}

function gitWithInput(repo: string, input: string, ...args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], {
    input,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "UT-TDD fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "UT-TDD fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
    windowsHide: true,
  }).trim();
}

function createFixtureRepo(): {
  repo: string;
  commit: string;
  moves: { from: string; to: string; kind: "dir" }[];
} {
  const repo = mkdtempSync(join(tmpdir(), "ut-tdd-restructure-scan-"));
  roots.push(repo);
  git(repo, "init", "-q");
  git(repo, "config", "core.autocrlf", "false");
  const fixture = JSON.parse(
    readFileSync(join(snapshotRoot, "dev/tests/fixtures/restructure-path-impact.json"), "utf8"),
  ) as {
    moves: { from: string; to: string; kind: "dir" }[];
    files: Record<string, string>;
  };
  for (const [path, value] of Object.entries(fixture.files)) {
    const target = join(repo, ...path.split("/"));
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, value.startsWith("hex:") ? Buffer.from(value.slice(4), "hex") : value);
  }
  mkdirSync(join(repo, "docs", "é"), { recursive: true });
  writeFileSync(join(repo, "docs", "é", "index.md"), "UTF-8 path ordering fixture\n");
  git(repo, "add", "--", ...Object.keys(fixture.files), "docs/é/index.md");
  const symlinkBlob = gitWithInput(
    repo,
    "docs/templates/prompts/quickstart.md",
    "hash-object",
    "-w",
    "--stdin",
  );
  git(repo, "update-index", "--add", "--cacheinfo", `120000,${symlinkBlob},src/path-link`);
  git(repo, "update-index", "--add", "--cacheinfo", `120000,${symlinkBlob},docs/archive/path-link`);
  git(repo, "commit", "-qm", "fixture");
  return { repo, commit: git(repo, "rev-parse", "HEAD"), moves: fixture.moves };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("read-only Git tree path scanner", () => {
  it("classifies path, relative, split, exclusion, URL, and binary references with byte offsets", () => {
    const { repo, commit, moves } = createFixtureRepo();
    const scan = scanReferences({ repo, baseCommit: commit, moves });

    expect(scan.base_commit).toBe(commit);
    expect(scan.summary.path).toBe(9);
    expect(scan.summary.relative).toBe(2);
    expect(
      scan.hits.filter((hit) => hit.kind === "relative").map((hit) => hit.resolvedPath),
    ).toEqual([
      "docs/design/harness/L6-function-design/api.md",
      "docs/design/harness/L6-function-design/api.md",
    ]);
    expect(scan.summary.segment_split).toBe(4);
    expect(scan.summary.tail_generic).toBe(1);
    expect(scan.summary.tail_distinctive).toBe(2);
    expect(scan.summary.excluded).toBe(3);
    expect(scan.hits.filter((hit) => hit.kind === "excluded").map((hit) => hit.file)).toEqual([
      "docs/archive/old.bin",
      "docs/archive/old.md",
      "docs/archive/path-link",
    ]);
    expect(scan.summary.excluded_pinned).toBe(0);
    expect(scan.summary.excluded_foreign_repo).toBe(1);
    expect(scan.summary.blocked_binary).toBe(2);
    expect(scan.summary.blocked_link).toBe(1);
    expect(
      scan.hits.some((hit) => hit.file === "src/path-link" && hit.kind === "blocked_link"),
    ).toBe(true);
    expect(
      scan.hits.some((hit) => hit.file === "docs/archive/path-link" && hit.kind === "excluded"),
    ).toBe(true);
    expect(
      scan.hits.some(
        (hit) => hit.file === "src/consumer.ts" && hit.text === "xdocs/templates/promptsx",
      ),
    ).toBe(false);
    const sameLine = scan.hits.filter((hit) => hit.file === "docs/reference.md" && hit.line === 2);
    expect(sameLine.map((hit) => hit.kind)).toContain("path");
    expect(sameLine.filter((hit) => hit.kind === "path")).toHaveLength(2);
    const spans = scan.hits.map((hit) => `${hit.file}:${hit.offset}:${hit.end}`);
    expect(new Set(spans).size).toBe(spans.length);
    expect(
      scan.fileSummaries.find((file) => file.file === "docs/archive/old.bin")?.disposition,
    ).toBe("excluded");

    const entriesByPath = new Map(listTreeFiles(repo, commit).map((entry) => [entry.path, entry]));
    const blobsByOid = readBlobs(repo, [...entriesByPath.values()]);
    for (const hit of scan.hits) {
      expect(hit.end).toBeGreaterThan(hit.offset);
      if (hit.line > 0) {
        const entry = entriesByPath.get(hit.file);
        expect(entry).toBeDefined();
        const content = entry ? blobsByOid.get(entry.oid) : undefined;
        expect(content?.subarray(hit.offset, hit.end).toString("utf8")).toBe(hit.text);
      }
    }
  });

  it("uses the selected commit, sorts by raw UTF-8 path bytes, and returns Git blob bytes", () => {
    const { repo, commit, moves } = createFixtureRepo();
    const entries = listTreeFiles(repo, commit);
    const paths = entries.map((entry) => entry.pathBytes);
    expect(paths).toEqual([...paths].sort(Buffer.compare));
    const data = readBlobs(repo, entries);
    const binaryEntry = entries.find((entry) => entry.path === "src/binary.bin");
    expect(binaryEntry).toBeDefined();
    if (!binaryEntry) throw new Error("binary fixture entry missing");
    expect(data.get(binaryEntry.oid)?.toString("hex")).toBe(
      "0070726566697820646f63732f74656d706c617465732f70726f6d7074732073756666697800",
    );

    const beforeWorktreeEdit = scanReferences({ repo, baseCommit: commit, moves });
    writeFileSync(join(repo, "src", "consumer.ts"), "uncommitted docs/templates/prompts/nope.md\n");
    const afterWorktreeEdit = scanReferences({ repo, baseCommit: commit, moves });
    expect(afterWorktreeEdit).toEqual(beforeWorktreeEdit);
    expect(afterWorktreeEdit.hits.some((hit) => hit.text.includes("nope"))).toBe(false);
  });

  it("rejects non-full commit ids before invoking Git", () => {
    const { repo } = createFixtureRepo();
    expect(() => listTreeFiles(repo, "HEAD")).toThrow("full 40-character lowercase SHA");
  });

  it("reports unique src file counts and separates runtime, comment, and fixture references", () => {
    const { repo, commit } = createFixtureRepo();
    const result = spawnSync(
      process.execPath,
      [
        join(snapshotRoot, "dev/scripts/measure-path-impact.mjs"),
        "--metrics-only",
        "--base-commit",
        commit,
      ],
      { cwd: repo, encoding: "utf8", windowsHide: true },
    );
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as {
      source_groups: { id: string; files_count: number; files: { file: string }[] }[];
      string_literals: {
        context_counts: { runtime: number; mention: number; other: number };
        files: { file: string }[];
      };
    };
    expect(report.source_groups.map((group) => [group.id, group.files_count])).toEqual([
      ["design_documents", 2],
      ["layer_directory_names", 2],
      ["templates", 4],
    ]);
    expect(
      report.source_groups
        .find((group) => group.id === "templates")
        ?.files.map((file) => file.file),
    ).toEqual(["src/comments.ts", "src/consumer.ts", "src/path-link", "src/utf8.ts"]);
    expect(report.string_literals.context_counts.runtime).toBeGreaterThan(0);
    expect(report.string_literals.context_counts.mention).toBeGreaterThan(0);
    expect(report.string_literals.context_counts.other).toBeGreaterThan(0);
    const literalFiles = report.string_literals.files.map((file) => file.file);
    expect(literalFiles).toContain(".github/workflows/check.yml");
    expect(literalFiles).toContain(".claude/settings.json");
    expect(literalFiles).toContain("tests/fixtures/path-reference.txt");
  });

  it("rejects a move-table digest mismatch before scanning", async () => {
    const baseCommit = "0394be4a254cbdc4ce10d9463a26455aac07b34a";
    const codemodCommit = git(snapshotRoot, "rev-parse", "HEAD");
    const moveTablePath =
      "docs/governance/candidates/v4-roadmap/migration/issue2196-move-table-rehearsal-canary15.json";
    expect(git(snapshotRoot, "merge-base", "--is-ancestor", baseCommit, "origin/main")).toBe("");
    expect(git(snapshotRoot, "cat-file", "-e", `${codemodCommit}:${moveTablePath}`)).toBe("");
    const result = spawnSync(
      process.execPath,
      [
        join(snapshotRoot, "dev/scripts/measure-path-impact.mjs"),
        "--base-commit",
        baseCommit,
        "--move-table",
        moveTablePath,
        "--move-table-sha256",
        "0".repeat(64),
        "--codemod-commit",
        codemodCommit,
      ],
      { cwd: snapshotRoot, encoding: "utf8", windowsHide: true },
    );
    expect(result.status).toBe(2);
    const report = JSON.parse(result.stdout) as {
      base_commit: string;
      codemod_commit: string;
      move_table_sha256: string;
      expected_move_table_sha256: string;
      stop_reasons: { reason: string; detail: string }[];
    };
    expect(report.base_commit).toBe(baseCommit);
    expect(report.codemod_commit).toBe(codemodCommit);
    expect(report.stop_reasons).toEqual([
      { reason: "table_invalid", detail: "move table sha256 does not match expected blob bytes" },
    ]);
    expect(report.expected_move_table_sha256).toBe("0".repeat(64));
    expect(report.move_table_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(report.move_table_sha256).not.toBe(report.expected_move_table_sha256);
  });
});

describe("segment_split は区切りを持つ移動元だけに適用する (L6 §5)", () => {
  const dirMove = { from: "tests", to: "verification/tests", kind: "dir" as const };
  const deepMove = {
    from: "docs/templates/prompts",
    to: "product/templates/prompts",
    kind: "dir" as const,
  };
  const archivePlansMove = {
    from: "docs/archive/plans",
    to: "dev/docs/archive/plans",
    kind: "dir" as const,
  };
  const index = {
    moves: [dirMove, deepMove, archivePlansMove],
    files: new Set<string>(),
    dirs: new Set<string>(),
  };
  const kinds = (line: string) =>
    candidatesForLine(line, "README.md", index).map((candidate) => candidate.kind);

  it("区切りの無い移動元の部分文字列 (contests) は候補にしない", () => {
    expect(kinds("The contests are documented.")).toEqual([]);
  });

  it("区切りの無い移動元でも、本当の path は path のまま", () => {
    expect(kinds("see tests/example.test.ts")).toEqual(["path"]);
  });

  it("区切りを escape した複数要素の参照は segment_split のまま", () => {
    for (const line of [
      String.raw`"docs\/templates\/prompts"`,
      String.raw`"docs\\templates\\prompts"`,
      `join(repoRoot, "docs", "templates", "prompts")`,
    ]) {
      expect(kinds(line)).toEqual(["segment_split"]);
    }
  });

  it("事前計算した finder は旧HEADの候補 oracle と一致し、旧APIとも同じ順序を保つ", () => {
    const files = new Set(["docs/templates/prompts/index.md"]);
    const dirs = new Set(["docs", "docs/templates", "docs/templates/prompts"]);
    const prepared = prepareCandidateFinder(index.moves);
    const lines = [
      String.raw`"docs\/templates\/prompts"`,
      String.raw`"docs\\templates\\prompts"`,
      `join(repoRoot, "docs", "templates", "prompts")`,
      `join(root, "docs", "archive", "plans")`,
      "see docs/templates/prompts. and docs/templates/prompts",
      "The contests text has no path segment hit.",
      'join(repoRoot "docs" "templates" "prompts")',
      '"docs/templates/prompts"',
    ];

    const project = (candidates: ReturnType<typeof candidatesForLine>) =>
      candidates.map(({ start, end, move, kind, text }) => ({
        start,
        end,
        move: move.from,
        kind,
        text,
      }));
    const legacyExpected = [
      [
        {
          start: 1,
          end: 25,
          move: "docs/templates/prompts",
          kind: "segment_split",
          text: "docs\\/templates\\/prompts",
        },
      ],
      [
        {
          start: 1,
          end: 25,
          move: "docs/templates/prompts",
          kind: "segment_split",
          text: "docs\\\\templates\\\\prompts",
        },
      ],
      [
        {
          start: 15,
          end: 45,
          move: "docs/templates/prompts",
          kind: "segment_split",
          text: '"docs", "templates", "prompts"',
        },
      ],
      [
        {
          start: 11,
          end: 37,
          move: "docs/archive/plans",
          kind: "segment_split",
          text: '"docs", "archive", "plans"',
        },
      ],
      [
        {
          start: 4,
          end: 26,
          move: "docs/templates/prompts",
          kind: "path",
          text: "docs/templates/prompts",
        },
        {
          start: 32,
          end: 54,
          move: "docs/templates/prompts",
          kind: "path",
          text: "docs/templates/prompts",
        },
      ],
      [],
      [
        {
          start: 34,
          end: 41,
          move: "docs/templates/prompts",
          kind: "tail_generic",
          text: "prompts",
        },
      ],
      [
        {
          start: 1,
          end: 23,
          move: "docs/templates/prompts",
          kind: "path",
          text: "docs/templates/prompts",
        },
      ],
    ];

    expect(lines.map((line) => project(prepared(line, "README.md", { files, dirs })))).toEqual(
      legacyExpected,
    );
    for (const line of lines) {
      expect(prepared(line, "README.md", { files, dirs })).toEqual(
        candidatesForLine(line, "README.md", { ...index, files, dirs }),
      );
    }
    const repeatedLine = `join(repoRoot, "docs", "templates", "prompts")`;
    expect(prepared(repeatedLine, "README.md", { files, dirs })).toEqual(
      candidatesForLine(repeatedLine, "README.md", { ...index, files, dirs }),
    );
    expect(prepared(repeatedLine, "consumer.ts", { files, dirs })).toEqual(
      candidatesForLine(repeatedLine, "consumer.ts", { ...index, files, dirs }),
    );
    const cachedSegment = prepared(repeatedLine, "README.md", { files, dirs }).find(
      (candidate) => candidate.kind === "segment_split",
    );
    expect(cachedSegment).toBeDefined();
    if (!cachedSegment) throw new Error("expected the cached segment candidate");
    cachedSegment.start = 0;
    expect(prepared(repeatedLine, "README.md", { files, dirs })).toEqual(
      candidatesForLine(repeatedLine, "README.md", { ...index, files, dirs }),
    );
  });

  it("basename が無い行では path/tail loop を省き、旧APIの無条件走査は保つ", () => {
    const reads = [0, 0];
    const names = ["src/item[1].ts", "src/example?.md"];
    const moves = names.map((from, index) => ({
      get from() {
        reads[index] = (reads[index] ?? 0) + 1;
        return from;
      },
      to: `dev/${from}`,
      kind: "file" as const,
    }));
    const prepared = prepareCandidateFinder(moves);
    const line = "The item1.ts example is not a matching basename.";

    reads.fill(0);
    expect(prepared(line, "README.md", { files: new Set(), dirs: new Set() })).toEqual([]);
    expect(reads).toEqual([1, 1]);

    reads.fill(0);
    expect(
      candidatesForLine(line, "README.md", {
        moves,
        files: new Set(),
        dirs: new Set(),
      }),
    ).toEqual([]);
    expect(reads.every((count) => count > 1)).toBe(true);
  });

  it("basename を含まない拡張子省略の relative 候補は事前判定後も残す", () => {
    const moves = [
      { from: "src/modules/guide.ts", to: "dev/modules/guide.ts", kind: "file" as const },
    ];
    const index = {
      moves,
      files: new Set(["src/modules/guide.ts"]),
      dirs: new Set(["src", "src/modules"]),
    };
    const line = 'import guide from "./modules/guide";';
    const prepared = prepareCandidateFinder(moves);
    const candidates = prepared(line, "src/consumer.ts", index);

    expect(candidates).toEqual(candidatesForLine(line, "src/consumer.ts", index));
    expect(candidates.map((candidate) => candidate.kind)).toEqual(["relative"]);
    expect(line.includes("guide.ts")).toBe(false);
  });

  it("複数の正規表現チャンクでも後半 basename の候補を拾う", () => {
    const moves = Array.from({ length: 64 }, (_, index) => {
      const from = `src/${String(index).padStart(2, "0")}-${"segment".repeat(12)}.md`;
      return { from, to: `dev/${from}`, kind: "file" as const };
    });
    const last = moves.at(-1);
    if (!last) throw new Error("expected a basename fixture");
    const basename = last.from.slice(last.from.lastIndexOf("/") + 1);
    const prepared = prepareCandidateFinder(moves);

    expect(prepared(basename, "README.md", { files: new Set(), dirs: new Set() })).toEqual([
      {
        start: 0,
        end: basename.length,
        move: last,
        kind: "tail_distinctive",
        text: basename,
      },
    ]);
  });
});

describe("same-repository URL refs are pinned only at full SHA length (L6 §5 / L7 085, 089)", () => {
  const move = {
    from: "docs/templates/prompts",
    to: "product/templates/prompts",
    kind: "dir" as const,
  };
  const index = { moves: [move], files: new Set<string>(), dirs: new Set<string>() };
  const url = (ref: string) =>
    [
      "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/blob",
      ref,
      "docs/templates/prompts/quickstart.md",
    ].join("/");
  const kinds = (line: string) =>
    candidatesForLine(line, "README.md", index).map((hit) => hit.kind);

  it.each(["main", "v1", "abc1234"])("treats mutable ref %s as a path occurrence", (ref) => {
    expect(kinds(url(ref))).toEqual(["path"]);
  });

  it("treats a 40-character non-hex ref as mutable", () => {
    expect(kinds(url("z".repeat(40)))).toEqual(["path"]);
  });

  it("excludes exactly a 40-hex SHA and keeps an adjacent bare occurrence", () => {
    const line = `${url("0123456789abcdef0123456789abcdef01234567")}; docs/templates/prompts/quickstart.md`;
    expect(kinds(line)).toEqual(["excluded_pinned", "path"]);
  });

  it("keeps a foreign repository excluded regardless of ref", () => {
    const line = "https://github.com/example/other/blob/main/docs/templates/prompts/quickstart.md";
    expect(kinds(line)).toEqual(["excluded_foreign_repo"]);
  });
});
