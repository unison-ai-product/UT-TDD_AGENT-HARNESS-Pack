import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runDesignProtectionCommand } from "../src/github/design-protection.ts";
import { SystemGitCommandPort } from "../src/github/git-diff.ts";
import { loadGate } from "./support/design-protection-restructure-gate.ts";
import {
  fixturePinFrom,
  makeMoveFixture,
} from "./support/design-protection-restructure-move-fixture.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
const runGitBuffer = (cwd: string, args: string[], input?: Buffer) =>
  execFileSync("git", ["-C", cwd, ...args], { input, encoding: "buffer" }) as Buffer;

function expectObjectMissing(cwd: string, oid: string): void {
  let found = true;
  try {
    git(cwd, "cat-file", "-e", `${oid}^{tree}`);
  } catch {
    found = false;
  }
  if (found) throw new Error(`expected ${oid} to be absent from repository object database`);
}

function prepareEvaluationClone(fixture: ReturnType<typeof makeMoveFixture>): {
  root: string;
  repo: string;
} {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-dprot-system-eval-"));
  const repo = join(root, "repo");
  try {
    execFileSync("git", [
      "clone",
      "--quiet",
      "--no-local",
      "--single-branch",
      "--branch",
      "base",
      fixture.root,
      repo,
    ]);
    git(repo, "config", "user.email", "test@example.invalid");
    git(repo, "config", "user.name", "UT-TDD test");
    expectObjectMissing(repo, fixture.expectedTree);

    // Build H from B in one index pass. Do not write the intermediate TE tree to the clone ODB.
    const patch = runGitBuffer(fixture.root, [
      "diff",
      "--binary",
      fixture.original,
      fixture.expectedTree,
    ]);
    git(repo, "read-tree", fixture.base);
    runGitBuffer(repo, ["apply", "--cached", "--binary", "-"], patch);
    const manualContent = execFileSync(
      "git",
      ["-C", fixture.root, "show", `${fixture.head}:dev/tests/t.test.ts`],
      { encoding: "buffer" },
    );
    const manualBlob = runGitBuffer(repo, ["hash-object", "-w", "--stdin"], manualContent)
      .toString("utf8")
      .trim();
    git(repo, "update-index", "--add", "--cacheinfo", `100644,${manualBlob},dev/tests/t.test.ts`);
    const headTree = git(repo, "write-tree");
    const headCommit = execFileSync(
      "git",
      ["-C", repo, "commit-tree", headTree, "-p", fixture.base],
      { encoding: "utf8", input: Buffer.from("fixture H with valid hand edit\n") },
    ).trim();
    git(repo, "update-ref", "refs/heads/fixture-head", headCommit);
    expectObjectMissing(repo, fixture.expectedTree);
    for (const path of [fixture.moveTablePath, fixture.handEditsPath, fixture.codemodEntryPath]) {
      expect(git(repo, "rev-parse", `${fixture.base}:${path}`)).toBe(
        git(repo, "rev-parse", `fixture-head:${path}`),
      );
    }
    return { root, repo };
  } catch (error) {
    removeTestTree(root);
    throw error;
  }
}

function fixtureScript(source: {
  expectedTree: string;
  original: string;
  binaryPatch: Buffer;
  observer: string;
  reportJson: string;
  exitOne?: boolean;
}): string {
  // This pinned fixture entry follows the gate-only internal export contract.
  // It applies a patch derived from E, so the test detects an ignored overlay.
  return `import { execFileSync } from "node:child_process";
import { writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
export function runCodemodWithEffectiveTree(args,effectiveTree) {
  const value=(flag)=>{const i=args.indexOf(flag);if(i<0||!args[i+1])throw new Error("missing "+flag);return args[i+1];};
  const base=value("--base-commit"),codemod=value("--codemod-commit"),table=value("--move-table"),sha=value("--move-table-sha256"),reportFile=value("--report-file");
  const objectDir=process.env.GIT_OBJECT_DIRECTORY;if(!objectDir)throw new Error("system port did not provide temp object directory");
  const indexFile=join(objectDir,"fixture-index"),env={...process.env,GIT_INDEX_FILE:indexFile};
  ${
    source.exitOne
      ? `writeFileSync(${JSON.stringify(source.observer)},JSON.stringify({args,base,codemod,table,sha,report:reportFile,objectDir,indexFile})); return {report:JSON.parse(${JSON.stringify(source.reportJson)}),reportFile,exit_code:1};`
      : `
  execFileSync("git",["-C",process.cwd(),"read-tree",effectiveTree],{env});
  const patch=Buffer.from(${JSON.stringify(source.binaryPatch.toString("base64"))},"base64");
  execFileSync("git",["-C",process.cwd(),"apply","--cached","--binary","-"],{env,input:patch});
  const tree=execFileSync("git",["-C",process.cwd(),"write-tree"],{env,encoding:"utf8"}).trim();
  if(tree!==${JSON.stringify(source.expectedTree)})throw new Error("reconstructed tree differs from pinned TE");
  let teTemp=false;try{execFileSync("git",["-C",process.cwd(),"cat-file","-e",tree+"^{tree}"],{env,stdio:"ignore"});teTemp=true;}catch{}
  const loose=join(objectDir,tree.slice(0,2),tree.slice(2));if(!existsSync(loose))throw new Error("TE tree is not a loose object in temp ODB");
  const oid=execFileSync("git",["-C",process.cwd(),"commit-tree",tree,"-p",base],{env,encoding:"utf8",input:Buffer.from("fixture codemod result\\n")}).trim();
  const report=JSON.parse(${JSON.stringify(source.reportJson)});report.codemod_commit=codemod;report.effective_tree=effectiveTree;report.tree_oid=tree;
  writeFileSync(${JSON.stringify(source.observer)},JSON.stringify({args,base,codemod,table,sha,report:reportFile,objectDir,indexFile,teTemp,tree,oid,loose,effectiveTree}));
  return {report,reportFile,exit_code:0,commitOid:oid};`
  }
}`;
}

function fixtureReportJson(
  tree: string,
  original: string,
  moveTablePath: string,
  moveTableSha256: string,
): string {
  return JSON.stringify({
    report_kind: "restructure-codemod",
    base_commit: original,
    move_table_path: moveTablePath,
    move_table_sha256: moveTableSha256,
    codemod_commit: "runtime-argument",
    resolution_table: { status: "empty", path: "", sha256: "" },
    counts: {},
    hits: [],
    stop_reasons: [],
    stopped: [],
    tail_generic: [],
    excluded: [],
    moved_file_count: 3,
    rewritten_file_count: 1,
    tree_oid: tree,
  });
}

function readCommandJson(lines: readonly string[]) {
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0] ?? "{}");
}

describe("system restructure codemod", () => {
  // 042(b): exit 1 must fail close, preserve protected-renamed, and include exit detail.
  it("U-DPROT-042(b): system script exit 1 fails closed with protected finding", {
    fails: true,
  }, async () => {
    const observerBase = mkdtempSync(join(tmpdir(), "ut-tdd-dprot-observer-"));
    const observer = join(observerBase, "seen.json");
    let fixture: ReturnType<typeof makeMoveFixture> | undefined;
    let isolatedRoot: string | undefined;
    try {
      const f = makeMoveFixture({
        protectedMove: true,
        codemodEntrySource: (ctx) =>
          fixtureScript({
            expectedTree: ctx.expectedTree,
            original: ctx.original,
            binaryPatch: ctx.binaryPatch,
            observer,
            reportJson: fixtureReportJson(
              ctx.expectedTree,
              ctx.original,
              ctx.moveTablePath,
              ctx.moveTableSha256,
            ),
            exitOne: true,
          }),
      });
      fixture = f;
      const isolated = prepareEvaluationClone(f);
      isolatedRoot = isolated.root;
      const gate = await loadGate();
      const result = gate.checkDesignProtection({
        baseRef: f.base,
        headRef: git(isolated.repo, "rev-parse", "fixture-head"),
        git: new SystemGitCommandPort(isolated.repo),
        pin: fixturePinFrom(f),
      });
      const seen = JSON.parse(readFileSync(observer, "utf8"));
      expect(result.ok).toBe(false);
      expect(result.classification).toBe("implementation");
      expect(result.violations).toContainEqual(
        expect.objectContaining({ code: "protected-renamed" }),
      );
      expect(result.restructure?.reasons).toContainEqual(
        expect.objectContaining({
          code: "restructure-codemod-failed",
          detail: expect.stringMatching(/exit.?1/i),
        }),
      );
      expect(seen.args).toEqual(
        expect.arrayContaining([
          "--base-commit",
          f.original,
          "--codemod-commit",
          f.base,
          "--move-table",
          f.moveTablePath,
          "--move-table-sha256",
          f.moveTableSha256,
          "--report-file",
        ]),
      );
      expect(existsSync(seen.objectDir)).toBe(false);
    } finally {
      if (fixture) removeTestTree(fixture.root);
      if (isolatedRoot) removeTestTree(isolatedRoot);
      removeTestTree(observerBase);
    }
  });

  // 048: run the production default system port, with the fixture pin supplied and no codemod override.
  it("U-DPROT-048: system port reconstructs private TE and preserves repository state", {
    fails: true,
  }, async () => {
    const observerBase = mkdtempSync(join(tmpdir(), "ut-tdd-dprot-observer-"));
    const observer = join(observerBase, "seen.json");
    let fixture: ReturnType<typeof makeMoveFixture> | undefined;
    let isolatedRoot: string | undefined;
    try {
      const f = makeMoveFixture({
        protectedMove: true,
        codemodEntrySource: (ctx) =>
          fixtureScript({
            expectedTree: ctx.expectedTree,
            original: ctx.original,
            binaryPatch: ctx.binaryPatch,
            observer,
            reportJson: fixtureReportJson(
              ctx.expectedTree,
              ctx.original,
              ctx.moveTablePath,
              ctx.moveTableSha256,
            ),
          }),
      });
      fixture = f;
      // makeMoveFixture includes the valid dev/tests/t.test.ts manual H edit by default.
      const isolated = prepareEvaluationClone(f);
      isolatedRoot = isolated.root;
      const beforeRefs = git(isolated.repo, "show-ref");
      const beforeHead = git(isolated.repo, "rev-parse", "HEAD");
      const beforeIndex = git(isolated.repo, "ls-files", "--stage");
      const beforeStatus = git(isolated.repo, "status", "--porcelain=v1", "-z");
      const beforeObjects = git(isolated.repo, "count-objects", "-v");
      const gate = await loadGate();
      const result = gate.checkDesignProtection({
        baseRef: f.base,
        headRef: git(isolated.repo, "rev-parse", "fixture-head"),
        git: new SystemGitCommandPort(isolated.repo),
        pin: fixturePinFrom(f),
        // Omit codemod so the default system port is exercised.
      });
      const seen = JSON.parse(readFileSync(observer, "utf8"));
      expect(result).toMatchObject({
        ok: true,
        classification: "restructure-move",
        restructure: { reasons: [] },
      });
      expect(result.restructure?.expectedTree).toBe(f.expectedTree);
      expect(result.restructure?.headTree).not.toBe(f.expectedTree);
      expect(seen.tree).toBe(f.expectedTree);
      expect(seen.args).toEqual(
        expect.arrayContaining([
          "--base-commit",
          f.original,
          "--codemod-commit",
          f.base,
          "--move-table",
          f.moveTablePath,
          "--move-table-sha256",
          f.moveTableSha256,
          "--report-file",
        ]),
      );
      expect(seen.teTemp).toBe(true);
      expect(existsSync(seen.loose)).toBe(false); // removed with the system port's temp object directory
      expect(git(isolated.repo, "show-ref")).toBe(beforeRefs);
      expect(git(isolated.repo, "rev-parse", "HEAD")).toBe(beforeHead);
      expect(git(isolated.repo, "ls-files", "--stage")).toBe(beforeIndex);
      expect(git(isolated.repo, "status", "--porcelain=v1", "-z")).toBe(beforeStatus);
      expect(git(isolated.repo, "count-objects", "-v")).toBe(beforeObjects);
      expectObjectMissing(isolated.repo, f.expectedTree);
      expect(existsSync(seen.objectDir)).toBe(false);
      expect(existsSync(seen.indexFile)).toBe(false);
    } finally {
      if (fixture) removeTestTree(fixture.root);
      if (isolatedRoot) removeTestTree(isolatedRoot);
      removeTestTree(observerBase);
    }
  });

  // 049 checks the production null-pin default and explicit fixture-pin system-port default.
  it("U-DPROT-049(default): null pin suppresses system codemod; explicit pin runs it", {
    fails: true,
  }, async () => {
    const observerBase = mkdtempSync(join(tmpdir(), "ut-tdd-dprot-049-observer-"));
    const observer = join(observerBase, "seen.json");
    let fixture: ReturnType<typeof makeMoveFixture> | undefined;
    let isolatedRoot: string | undefined;
    try {
      const f = makeMoveFixture({
        protectedMove: true,
        codemodEntrySource: (ctx) =>
          fixtureScript({
            expectedTree: ctx.expectedTree,
            original: ctx.original,
            binaryPatch: ctx.binaryPatch,
            observer,
            reportJson: fixtureReportJson(
              ctx.expectedTree,
              ctx.original,
              ctx.moveTablePath,
              ctx.moveTableSha256,
            ),
          }),
      });
      fixture = f;
      const isolated = prepareEvaluationClone(f);
      isolatedRoot = isolated.root;
      const headRef = git(isolated.repo, "rev-parse", "fixture-head");
      const unpinnedLines: string[] = [];
      const unpinnedDeps = {
        git: new SystemGitCommandPort(isolated.repo),
        write: (line: string) => unpinnedLines.push(line),
      };
      const unpinnedCode = runDesignProtectionCommand(
        ["--base", f.base, "--head", headRef, "--json"],
        unpinnedDeps,
      );
      const unpinned = readCommandJson(unpinnedLines);
      expect(unpinnedCode).toBe(1);
      expect(unpinned).toMatchObject({
        ok: false,
        classification: "implementation",
        violations: expect.arrayContaining([
          expect.objectContaining({ code: "protected-renamed", from: "docs/design/harness/x.md" }),
        ]),
      });
      expect(unpinned.restructure?.evaluated).toBe(false);
      expect(existsSync(observer)).toBe(false);

      const pinnedLines: string[] = [];
      const pinnedDeps = Object.assign(
        {
          git: new SystemGitCommandPort(isolated.repo),
          write: (line: string) => pinnedLines.push(line),
        },
        { pin: fixturePinFrom(f) },
      );
      const pinnedCode = runDesignProtectionCommand(
        ["--base", f.base, "--head", headRef, "--json"],
        pinnedDeps,
      );
      const pinned = readCommandJson(pinnedLines);
      expect(pinnedCode).toBe(0);
      expect(pinned).toMatchObject({
        ok: true,
        classification: "restructure-move",
        violations: [],
        restructure: {
          evaluated: true,
          moveTableSha256: f.moveTableSha256,
          handEditsSha256: f.handEditsSha256,
          codemodCommit: f.base,
          expectedTree: f.expectedTree,
          reasons: [],
        },
      });
      const seen = JSON.parse(readFileSync(observer, "utf8"));
      expect(seen.args).toEqual(
        expect.arrayContaining([
          "--base-commit",
          f.original,
          "--codemod-commit",
          f.base,
          "--move-table",
          f.moveTablePath,
          "--move-table-sha256",
          f.moveTableSha256,
          "--report-file",
        ]),
      );
      expect(seen.tree).toBe(f.expectedTree);
      expect(seen.teTemp).toBe(true);
      expect(existsSync(seen.loose)).toBe(false);
      expect(existsSync(seen.objectDir)).toBe(false);
      expect(existsSync(seen.indexFile)).toBe(false);
      expectObjectMissing(isolated.repo, f.expectedTree);
    } finally {
      if (fixture) removeTestTree(fixture.root);
      if (isolatedRoot) removeTestTree(isolatedRoot);
      removeTestTree(observerBase);
    }
  });
});
