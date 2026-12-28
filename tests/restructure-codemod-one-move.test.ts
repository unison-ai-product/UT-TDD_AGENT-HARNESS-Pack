import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { listTreeFiles, readBlobs } from "../src/restructure/git-tree.ts";
import { buildRestructureCommit } from "../src/restructure/reference-codemod.ts";
import { planReferenceRewrites } from "../src/restructure/reference-rewrite.ts";
import { scanReferences } from "../src/restructure/reference-scan.ts";

function git(root: string, args: readonly string[]): Buffer {
  return execFileSync("git", ["-C", root, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

function writeTree(repo: string, targetRoot: string, commit: string): void {
  const entries = listTreeFiles(repo, commit);
  const blobs = readBlobs(repo, entries);
  for (const entry of entries) {
    const target = join(targetRoot, ...entry.path.split("/"));
    const blob = blobs.get(entry.oid);
    if (!blob) throw new Error(`fixture commit blob is missing: ${entry.path}`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, blob);
  }
}

function runNodeCli(packageEntry: string, args: readonly string[], cwd: string): void {
  execFileSync(process.execPath, [fileURLToPath(import.meta.resolve(packageEntry)), ...args], {
    cwd,
    stdio: "pipe",
    windowsHide: true,
  });
}

function runVitestCli(args: readonly string[], cwd: string): void {
  const packageJson = fileURLToPath(import.meta.resolve("vitest/package.json"));
  const cli = join(dirname(packageJson), "vitest.mjs");
  execFileSync(process.execPath, [cli, ...args], { cwd, stdio: "pipe", windowsHide: true });
}

describe("one-move codemod toolchain fixture", () => {
  it("rewrites one import and passes real typecheck, Vitest assertions, and Biome", async () => {
    const repo = mkdtempSync(join(tmpdir(), "ut-tdd-restructure-one-move-"));
    const output = mkdtempSync(join(tmpdir(), "ut-tdd-restructure-one-move-output-"));
    const project = join(repo, "fixture");
    try {
      const sourcePath = join(project, "src", "old", "answer.js");
      const consumerPath = join(project, "tests", "smoke.js");
      mkdirSync(dirname(sourcePath), { recursive: true });
      mkdirSync(dirname(consumerPath), { recursive: true });
      writeFileSync(sourcePath, "/** @type {number} */\nexport const answer = 42;\n", "utf8");
      writeFileSync(
        consumerPath,
        'import { answer } from "../src/old/answer.js";\n\n/** @returns {number} */\nexport function readAnswer() {\n  return answer;\n}\n',
        "utf8",
      );
      writeFileSync(
        join(project, "tests", "smoke.test.js"),
        'import assert from "node:assert/strict";\nimport { readAnswer } from "./smoke.js";\n\nglobalThis.test("the moved consumer returns 42", () => {\n  assert.equal(readAnswer(), 42);\n});\n',
        "utf8",
      );
      const fixtureBiomeConfig = {
        files: { includes: ["src/**/*.js", "tests/**/*.js"] },
        formatter: { enabled: true, indentStyle: "space", indentWidth: 2, lineWidth: 100 },
        linter: { enabled: true, rules: { recommended: true } },
        javascript: { formatter: { quoteStyle: "double", semicolons: "always" } },
      };
      writeFileSync(join(project, "biome.json"), `${JSON.stringify(fixtureBiomeConfig)}\n`, "utf8");
      writeFileSync(join(project, "package.json"), '{"type":"module"}\n', "utf8");
      git(repo, ["init", "--quiet"]);
      git(repo, ["config", "user.name", "Fixture"]);
      git(repo, ["config", "user.email", "fixture@example.invalid"]);
      git(repo, ["add", "fixture"]);
      git(repo, ["commit", "--quiet", "-m", "one-move fixture base"]);
      const baseCommit = git(repo, ["rev-parse", "HEAD"]).toString("ascii").trim();
      const moves = [{ from: "fixture/src/old", to: "fixture/src/new", kind: "dir" as const }];
      const scan = scanReferences({ repo, baseCommit, moves });
      const planned = planReferenceRewrites({
        hits: scan.hits.map((hit) => ({ ...hit, replacement: "" })),
        moves,
        resolutions: [],
      });
      expect(planned.ok).toBe(true);
      if (!planned.ok) throw new Error(JSON.stringify(planned));

      const replacementByHit = new Map(
        planned.edits.map(
          (edit) => [`${edit.file}\0${edit.blob}\0${edit.offset}`, edit.replacement] as const,
        ),
      );
      const result = buildRestructureCommit({
        repo,
        baseCommit,
        codemodCommit: baseCommit,
        moveTablePath: "fixture/moves.json",
        moveTableSha256: "a".repeat(64),
        moves,
        baseEntries: listTreeFiles(repo, baseCommit),
        baseBlobs: readBlobs(repo, listTreeFiles(repo, baseCommit)),
        hits: scan.hits.map((hit) => ({
          ...hit,
          replacement: replacementByHit.get(`${hit.file}\0${hit.blob}\0${hit.offset}`) ?? "",
        })),
        counts: scan.summary,
        resolutionTables: [],
        normalizePath: (path) => path.toLowerCase(),
        commitMessage: "one-move codemod fixture",
      });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(JSON.stringify(result.report));
      expect(result.report.moved_file_count).toBe(1);
      expect(result.report.rewritten_file_count).toBe(1);

      writeTree(repo, output, result.commitOid);
      const movedConsumer = readFileSync(join(output, "fixture", "tests", "smoke.js"), "utf8");
      expect(movedConsumer).toContain('"../src/new/answer.js"');
      expect(movedConsumer).not.toContain("../src/old/answer.js");

      runNodeCli(
        "typescript/bin/tsc",
        [
          "--allowJs",
          "--checkJs",
          "--noEmit",
          "--strict",
          "--target",
          "ES2022",
          "--module",
          "NodeNext",
          "--moduleResolution",
          "NodeNext",
          "src/new/answer.js",
          "tests/smoke.js",
        ],
        join(output, "fixture"),
      );

      const biomeRoot = join(output, "fixture");
      runNodeCli(
        "@biomejs/biome/bin/biome",
        ["check", "src/new/answer.js", "tests/smoke.js", "tests/smoke.test.js"],
        biomeRoot,
      );

      const vitestReportPath = join(output, "vitest-results.json");
      runVitestCli(
        [
          "run",
          "--globals",
          "--root",
          biomeRoot,
          "--reporter=json",
          `--outputFile=${vitestReportPath}`,
        ],
        biomeRoot,
      );
      const vitestReport = JSON.parse(readFileSync(vitestReportPath, "utf8")) as {
        numTotalTestSuites: number;
        numPassedTestSuites: number;
        numTotalTests: number;
        numPassedTests: number;
        testResults: { name: string }[];
      };
      expect(vitestReport).toMatchObject({
        numTotalTestSuites: 1,
        numPassedTestSuites: 1,
        numTotalTests: 1,
        numPassedTests: 1,
      });
      expect(vitestReport.testResults[0]?.name).toContain("smoke.test.js");

      const smokeModule = await import(pathToFileURL(join(biomeRoot, "tests", "smoke.js")).href);
      expect(smokeModule.readAnswer()).toBe(42);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(output, { recursive: true, force: true });
    }
  }, 90_000);
});
