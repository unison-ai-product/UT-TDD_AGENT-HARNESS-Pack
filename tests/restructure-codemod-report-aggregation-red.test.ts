import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect } from "vitest";
import { checkPostMoveReferences } from "../src/restructure/independent-reference-check.ts";
import { writePinnedNodeDependencyBootstrap } from "../src/restructure/pinned-node-dependency-bootstrap.ts";
import { redWithPreparationPair } from "./support/red-pair.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

const SNAPSHOT_ROOT = headSnapshotRoot();
const CODEMOD_SCRIPT = join(SNAPSHOT_ROOT, "dev/scripts/codemod-restructure.mjs");
const MOVE_TABLE_PATH =
  "docs/governance/candidates/v4-roadmap/migration/issue2237-move-table-report-red.json";

type Move = { from: string; to: string; kind: "file" | "dir" };
type Fixture = {
  root: string;
  baseCommit: string;
  codemodCommit: string;
  tableSha256: string;
  cleanup: () => void;
};
type ProducerRun = {
  exitCode: number;
  stdout: string;
  bytes: Buffer;
  report: Record<string, unknown>;
};

function git(root: string, args: readonly string[]): Buffer {
  return execFileSync("git", ["-C", root, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

function sha256(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeFixture(files: Record<string, string>, moves: Move[]): Fixture {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-2237-report-red-"));
  try {
    git(root, ["init", "--quiet"]);
    git(root, ["checkout", "-b", "main"]);
    git(root, ["config", "user.name", "Fixture"]);
    git(root, ["config", "user.email", "fixture@example.invalid"]);
    git(root, ["config", "core.autocrlf", "false"]);
    for (const [path, content] of Object.entries(files)) {
      const absolute = join(root, ...path.split("/"));
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, content, "utf8");
    }
    git(root, ["add", "--all"]);
    git(root, ["commit", "--quiet", "-m", "report aggregation base"]);
    const baseCommit = git(root, ["rev-parse", "HEAD"]).toString("ascii").trim();
    git(root, ["update-ref", "refs/remotes/origin/main", baseCommit]);

    const tableBytes = Buffer.from(
      `${JSON.stringify({ schema_version: 1, base_commit: baseCommit, moves })}\n`,
      "utf8",
    );
    const tableFile = join(root, ...MOVE_TABLE_PATH.split("/"));
    mkdirSync(dirname(tableFile), { recursive: true });
    writeFileSync(tableFile, tableBytes);
    git(root, ["add", MOVE_TABLE_PATH]);
    git(root, ["commit", "--quiet", "-m", "freeze report move table"]);
    const codemodCommit = git(root, ["rev-parse", "HEAD"]).toString("ascii").trim();
    return {
      root,
      baseCommit,
      codemodCommit,
      tableSha256: sha256(tableBytes),
      cleanup: () => rmSync(root, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function runProducer(fixture: Fixture, date: string): ProducerRun {
  const reportPath = join(fixture.root, "report.json");
  if (existsSync(join(fixture.root, "node_modules")))
    throw new Error("synthetic codemod checkout must not contain node_modules");
  const dependencyBootstrap = writePinnedNodeDependencyBootstrap({
    path: join(fixture.root, `pinned-dependencies-${sha256(date)}.mjs`),
    lockfilePath: join(SNAPSHOT_ROOT, "package-lock.json"),
  });
  const args = [
    ...dependencyBootstrap,
    CODEMOD_SCRIPT,
    "--base-commit",
    fixture.baseCommit,
    "--move-table",
    MOVE_TABLE_PATH,
    "--move-table-sha256",
    fixture.tableSha256,
    "--codemod-commit",
    fixture.codemodCommit,
    "--report-file",
    reportPath,
  ];
  let stdout = "";
  let exitCode = 0;
  try {
    stdout = execFileSync(process.execPath, args, {
      cwd: fixture.root,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (error) {
    const failed = error as { status?: number; stdout?: Buffer | string };
    exitCode = failed.status ?? 1;
    stdout = failed.stdout?.toString() ?? "";
  }
  const bytes = readFileSync(reportPath);
  if (exitCode === 0 && !/^[0-9a-f]{40}$/.test(stdout.trim())) {
    throw new Error("successful report fixture must print its exact head oid");
  }
  return {
    exitCode,
    stdout: stdout.trim(),
    bytes,
    report: JSON.parse(bytes.toString("utf8")) as Record<string, unknown>,
  };
}

function sourceDigest(rows: readonly Record<string, unknown>[]): string {
  const sorted = [...rows].sort(
    (left, right) =>
      Buffer.compare(Buffer.from(String(left.file)), Buffer.from(String(right.file))) ||
      Number(left.offset) - Number(right.offset),
  );
  const lines = sorted.map((row) => [row.file, row.blob, row.offset, row.end, row.text].join("\t"));
  return sha256(lines.length === 0 ? Buffer.alloc(0) : `${lines.join("\n")}\n`);
}

function noOpDigest(rows: readonly Record<string, unknown>[]): string {
  const sorted = [...rows].sort(
    (left, right) =>
      Buffer.compare(Buffer.from(String(left.file)), Buffer.from(String(right.file))) ||
      Number(left.offset) - Number(right.offset) ||
      Buffer.compare(Buffer.from(String(left.head_file)), Buffer.from(String(right.head_file))) ||
      Number(left.head_offset) - Number(right.head_offset),
  );
  const lines = sorted.map((row) =>
    [
      row.file,
      row.blob,
      row.offset,
      row.end,
      row.text,
      row.head_file,
      row.head_blob,
      row.head_offset,
      row.head_end,
    ].join("\t"),
  );
  return sha256(lines.length === 0 ? Buffer.alloc(0) : `${lines.join("\n")}\n`);
}

describe("Issue #2237 producer report aggregation (Red)", () => {
  redWithPreparationPair(
    "CANDIDATE-U-RCODEMOD-063: aggregate actual contract reports deterministically and admit them with check 8",
    (t) => {
      const fixture = makeFixture(
        {
          "tests/unit.test.ts": "export {};\n",
          "vitest.config.ts": "export default {};\n",
          "src/config.ts": 'const testFile = "tests/unit.test.ts";\n',
          "src/reader.ts": 'const guide = "docs/guide.md";\n',
          "docs/guide.md": "Guide content.\n",
          "notes.md": "Mention tests in prose; vitest.config.ts remains a name.\n",
          "CLAUDE.md": "Policy index.\n",
          "AGENTS.md": "Codex policy.\n",
          ".claude/CLAUDE.md": "Runtime policy.\n",
          "docs/governance/README.md": "Canonical documents.\n",
        },
        [
          { from: "tests", to: "dev/checks", kind: "dir" },
          { from: "vitest.config.ts", to: "dev/vitest.config.ts", kind: "file" },
        ],
      );
      try {
        const first = runProducer(fixture, "2026-01-01T00:00:00Z");
        expect([0, 3]).toContain(first.exitCode);
        if (first.exitCode === 3) {
          expect(first.stdout).toBe("");
          expect(first.report.stop_reasons).toEqual(
            expect.arrayContaining([expect.objectContaining({ reason: "unresolved" })]),
          );
          t.expect(first.exitCode).toBe(0);
          return;
        }

        const second = runProducer(fixture, "2026-02-01T00:00:00Z");
        expect(second.exitCode).toBe(0);
        const report = first.report;
        const classes = (report.contract_classes ?? {}) as Record<string, Record<string, unknown>>;
        const prose = classes.prose_bare ?? {};
        const suffix = classes.suffix_stable ?? {};
        const literal = classes.literal_anchored ?? {};
        const proseRows = Array.isArray(prose.occurrences)
          ? (prose.occurrences as Record<string, unknown>[])
          : [];
        const suffixRows = Array.isArray(suffix.occurrences)
          ? (suffix.occurrences as Record<string, unknown>[])
          : [];
        const literalRows = Array.isArray(literal.occurrences)
          ? (literal.occurrences as Record<string, unknown>[])
          : [];

        t.expect(first.exitCode).toBe(0);
        t.expect(second.exitCode).toBe(0);
        t.expect(second.bytes).toEqual(first.bytes);
        t.expect(first.stdout).toMatch(/^[0-9a-f]{40}$/);
        t.expect(second.stdout).toMatch(/^[0-9a-f]{40}$/);
        t.expect(second.stdout).not.toBe(first.stdout);
        t.expect(report.counts).toMatchObject({ ambiguous: 2, path: 1 });
        t.expect(Object.keys(classes).sort()).toEqual([
          "join_anchored",
          "literal_anchored",
          "prose_bare",
          "suffix_stable",
        ]);
        t.expect(prose).toMatchObject({ count: 1 });
        t.expect(prose?.digest).toBe(noOpDigest(proseRows));
        t.expect(suffix).toMatchObject({ count: 1, upper_bound: 1, kept: 1 });
        t.expect(suffix?.digest).toBe(noOpDigest(suffixRows));
        t.expect(literal).toMatchObject({ count: 1, rewritten_count: 1 });
        t.expect(literal?.digest).toBe(sourceDigest(literalRows));
        t.expect(report.unclassified_count).toBe(0);
        t.expect(report.path_demoted).toEqual({});

        const machine = (report.machine_read_md ?? { paths: [], sha256: "" }) as {
          paths: string[];
          sha256: string;
        };
        const expectedMachinePaths = [
          ".claude/CLAUDE.md",
          "AGENTS.md",
          "CLAUDE.md",
          "docs/governance/README.md",
          "docs/guide.md",
        ];
        t.expect(machine.paths).toEqual(expectedMachinePaths);
        t.expect(machine.sha256).toBe(sha256(`${expectedMachinePaths.join("\n")}\n`));

        const firstHead = first.stdout;
        rmSync(join(fixture.root, "report.json"), { force: true });
        git(fixture.root, ["checkout", "--detach", firstHead]);
        const admitted = checkPostMoveReferences({
          baseCommit: fixture.baseCommit,
          moveTable: { path: MOVE_TABLE_PATH, sha256: fixture.tableSha256 },
          head: firstHead,
          codemodCommit: fixture.codemodCommit,
          reportData: report,
          trustedRepoRoot: { path: fixture.root },
        });
        t.expect(admitted.checks["8"].status).toBe("pass");
        t.expect(admitted.checks["6"].status).toBe("pass");
      } finally {
        fixture.cleanup();
      }
    },
  );
});
