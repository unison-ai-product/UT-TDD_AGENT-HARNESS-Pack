import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { writePinnedNodeDependencyBootstrap } from "../src/restructure/pinned-node-dependency-bootstrap.ts";
import type { VerificationResult } from "../src/restructure/tree-hash-types.ts";
import {
  canonicalJson,
  type Files,
  GitRepo,
  sha256,
} from "./support/restructure-tree-hash-fixture.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

function sourceFiles(repoRoot: string): Files {
  const files: Files = {};
  const visit = (path: string): void => {
    if (files[path]) return;
    const content = readFileSync(join(repoRoot, path));
    files[path] = { content };
    const source = content.toString("utf8");
    for (const match of source.matchAll(/(?:from\s*|import\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
      const dependency = join(dirname(path), match[1] as string).replaceAll("\\", "/");
      visit(dependency);
    }
  };
  visit("dev/scripts/codemod-restructure.mjs");
  return files;
}

describe("restructure tree hash uses the pinned codemod commit", { timeout: 240_000 }, () => {
  it("CANDIDATE-U-RCODEMOD-091: runs the committed codemod and stops before child launch on a pin mismatch", () => {
    const repo = GitRepo.init();
    try {
      const snapshotRoot = headSnapshotRoot();
      const packageLockText = readFileSync(join(snapshotRoot, "package-lock.json"), "utf8");
      const files: Files = {
        ...sourceFiles(snapshotRoot),
        "package-lock.json": { content: packageLockText },
        // 本体の印。codemod の commit が移動前・移動後のどちらの配置でも、実在する scripts を引く。
        "package.json": {
          content: `${JSON.stringify({ utTdd: { artifactProfile: "source" } })}\n`,
        },
        "README.md": { content: "synthetic rehearsal\n" },
        "src/a.ts": { content: "export const a = 1;\n" },
      };
      const baseCommit = repo.commit(repo.tree(files), []);
      repo.git(["update-ref", "refs/remotes/origin/main", baseCommit]);
      const moveTablePath =
        "docs/governance/candidates/v4-roadmap/migration/move-table-rehearsal-canary16.json";
      const moveTableText = `${JSON.stringify(
        {
          schema_version: 1,
          base_commit: baseCommit,
          moves: [{ from: "src/a.ts", to: "lib/a.ts", kind: "file" }],
        },
        null,
        2,
      )}\n`;
      const moveTableSha = sha256(moveTableText);
      const resolutionPath =
        "docs/governance/candidates/v4-roadmap/migration/issue2238-move-resolutions-canary16.json";
      const resolutionText = `${JSON.stringify(
        {
          schema_version: 1,
          move_table_sha256: moveTableSha,
          supersedes: null,
          resolutions: [],
        },
        null,
        2,
      )}\n`;
      const codemodFiles: Files = {
        ...files,
        [moveTablePath]: { content: moveTableText },
        [resolutionPath]: { content: resolutionText },
      };
      const codemodCommit = repo.commit(repo.tree(codemodFiles), [baseCommit], "pinned codemod");
      const exactFiles: Files = { ...files, "lib/a.ts": files["src/a.ts"] as Files[string] };
      delete exactFiles["src/a.ts"];
      const exactHead = repo.commit(repo.tree(exactFiles), [codemodCommit], "expected exact head");
      repo.git(["read-tree", baseCommit]);
      const indexPath = join(repo.dir, ".git", "index");
      const indexBefore = readFileSync(indexPath);
      const recordPath = join(repo.dir, "tree-hash-result.json");
      const dependencyBootstrap = writePinnedNodeDependencyBootstrap({
        path: join(repo.dir, ".git", "verifier-pinned-dependencies.mjs"),
        lockfilePath: join(snapshotRoot, "package-lock.json"),
      });
      const command = spawnSync(
        process.execPath,
        [
          ...dependencyBootstrap,
          join(snapshotRoot, "dev/scripts/verify-restructure-tree.mjs"),
          "--base-commit",
          baseCommit,
          "--move-table",
          moveTablePath,
          "--move-table-sha256",
          moveTableSha,
          "--codemod-commit",
          codemodCommit,
          "--exact-head",
          exactHead,
          "--record-file",
          recordPath,
        ],
        { cwd: repo.dir, env: process.env, encoding: "utf8", windowsHide: true },
      );
      const recordBytes = existsSync(recordPath) ? readFileSync(recordPath, "utf8") : "<missing>";
      expect(
        command.status,
        `status=${command.status} error=${command.error?.message ?? ""}\nstderr=${command.stderr}\nstdout=${command.stdout}\nrecord=${recordBytes}`,
      ).toBe(0);
      const output = JSON.parse(recordBytes) as Record<string, unknown>;
      const verified = output.result as VerificationResult;
      expect(verified.match).toBe(true);
      expect(verified.expected_tree).toBe(repo.git(["rev-parse", `${exactHead}^{tree}`]));
      expect(verified.rerun_diff).toBe(0);
      expect(output.result_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(recordBytes).toBe(canonicalJson(output));
      expect(output.result_sha256).toBe(sha256(canonicalJson(verified)));
      expect(readFileSync(indexPath).equals(indexBefore)).toBe(true);
      expect(recordPath).toContain(repo.dir);

      const mismatchedLock = JSON.parse(packageLockText) as {
        packages: Record<string, { dependencies?: Record<string, string>; version?: string }>;
      };
      const mismatchedRootPackage = mismatchedLock.packages[""];
      const mismatchedMarkedPackage = mismatchedLock.packages["node_modules/marked"];
      if (!mismatchedRootPackage?.dependencies || !mismatchedMarkedPackage)
        throw new Error("snapshot lockfile has no direct marked package entry");
      mismatchedRootPackage.dependencies.marked = "0.0.0";
      mismatchedMarkedPackage.version = "0.0.0";
      const mismatchedLockText = `${JSON.stringify(mismatchedLock, null, 2)}\n`;
      const launchMarkerPath = join(repo.dir, "mismatched-codemod-launched");
      const mismatchedBaseFiles: Files = {
        ...files,
        "package-lock.json": { content: mismatchedLockText },
        "dev/scripts/codemod-restructure.mjs": {
          content:
            'import { writeFileSync } from "node:fs"; writeFileSync(process.env.UT_TDD_PIN_MISMATCH_LAUNCH_MARKER, "launched");\n',
        },
      };
      const mismatchedBaseCommit = repo.commit(
        repo.tree(mismatchedBaseFiles),
        [],
        "base with dependency pin that is not installed",
      );
      repo.git(["update-ref", "refs/remotes/origin/main", mismatchedBaseCommit]);
      const mismatchedMoveTableText = `${JSON.stringify(
        {
          schema_version: 1,
          base_commit: mismatchedBaseCommit,
          moves: [{ from: "src/a.ts", to: "lib/a.ts", kind: "file" }],
        },
        null,
        2,
      )}\n`;
      const mismatchedMoveTableSha = sha256(mismatchedMoveTableText);
      const mismatchedResolutionText = `${JSON.stringify(
        {
          schema_version: 1,
          move_table_sha256: mismatchedMoveTableSha,
          supersedes: null,
          resolutions: [],
        },
        null,
        2,
      )}\n`;
      const mismatchedCodemodFiles: Files = {
        ...mismatchedBaseFiles,
        [moveTablePath]: { content: mismatchedMoveTableText },
        [resolutionPath]: { content: mismatchedResolutionText },
      };
      const mismatchedCodemodCommit = repo.commit(
        repo.tree(mismatchedCodemodFiles),
        [mismatchedBaseCommit],
        "codemod with uninstalled dependency pin",
      );
      const mismatchedExactFiles: Files = {
        ...mismatchedBaseFiles,
        "lib/a.ts": files["src/a.ts"] as Files[string],
      };
      delete mismatchedExactFiles["src/a.ts"];
      const mismatchedExactHead = repo.commit(
        repo.tree(mismatchedExactFiles),
        [mismatchedCodemodCommit],
        "exact head with mismatched dependency pin",
      );
      const mismatchRecordPath = join(repo.dir, "dependency-mismatch-record.json");
      const mismatchCommand = spawnSync(
        process.execPath,
        [
          ...dependencyBootstrap,
          join(snapshotRoot, "dev/scripts/verify-restructure-tree.mjs"),
          "--base-commit",
          mismatchedBaseCommit,
          "--move-table",
          moveTablePath,
          "--move-table-sha256",
          mismatchedMoveTableSha,
          "--codemod-commit",
          mismatchedCodemodCommit,
          "--exact-head",
          mismatchedExactHead,
          "--record-file",
          mismatchRecordPath,
        ],
        {
          cwd: repo.dir,
          env: { ...process.env, UT_TDD_PIN_MISMATCH_LAUNCH_MARKER: launchMarkerPath },
          encoding: "utf8",
          windowsHide: true,
        },
      );
      const mismatchRecordBytes = existsSync(mismatchRecordPath)
        ? readFileSync(mismatchRecordPath, "utf8")
        : "<missing>";
      expect(
        mismatchCommand.status,
        `status=${mismatchCommand.status} error=${mismatchCommand.error?.message ?? ""}\nstderr=${mismatchCommand.stderr}\nstdout=${mismatchCommand.stdout}\nrecord=${mismatchRecordBytes}`,
      ).toBe(2);
      const mismatchRecord = JSON.parse(mismatchRecordBytes) as Record<string, unknown>;
      expect(mismatchRecord).toMatchObject({
        classification: "codemod_stopped",
        ok: false,
      });
      expect(JSON.stringify(mismatchRecord)).toMatch(/codemod dependency resolution stopped/);
      expect(mismatchRecord).not.toHaveProperty("codemodGeneratedCommit");
      expect(mismatchRecord).not.toHaveProperty("expected_tree");
      expect(existsSync(launchMarkerPath)).toBe(false);
    } finally {
      repo.cleanup();
    }
  });
});
