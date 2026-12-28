import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { cleanupPreviewWorktree } from "../src/feedback/baseline-preview.ts";

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

function lstatExists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function normalizedWorktreePaths(repo: string): string[] {
  const output = git(repo, ["worktree", "list", "--porcelain", "-z"]);
  return output
    .split("\0")
    .filter((field) => field.startsWith("worktree "))
    .map((field) => {
      const path = field.slice("worktree ".length).replaceAll("\\", "/");
      return process.platform === "win32" ? path.toLowerCase() : path;
    });
}

function normalizedPath(path: string): string {
  const resolved = resolve(path).replaceAll("\\", "/");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

describe("cleanupPreviewWorktree: #661 junction sentinel", () => {
  it.skipIf(process.platform !== "win32")(
    "removes a registered preview junction without changing the primary sentinel",
    () => {
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ut-bpc-junction-")));
      const repo = join(root, "repo");
      const preview = join(root, "preview");
      const primaryNodeModules = join(repo, "node_modules");
      const previewNodeModules = join(preview, "node_modules");
      const sentinel = join(primaryNodeModules, "sentinel.txt");
      const sentinelBytes = Buffer.from("primary node_modules sentinel\r\n", "utf8");
      let junctionCreated = false;
      let repoInitialized = false;
      let testFailed = false;
      let testError: unknown;
      let cleanupFailed = false;
      let cleanupError: unknown;

      try {
        git(root, ["init", "-q", repo]);
        repoInitialized = true;
        writeFileSync(join(repo, "tracked.txt"), "fixture\n");
        git(repo, ["add", "tracked.txt"]);
        git(repo, [
          "-c",
          "user.name=UT-TDD test fixture",
          "-c",
          "user.email=ut-tdd-test@example.invalid",
          "commit",
          "-q",
          "-m",
          "fixture",
        ]);
        mkdirSync(primaryNodeModules);
        writeFileSync(sentinel, sentinelBytes);
        git(repo, ["worktree", "add", "-q", "--detach", preview]);

        expect(normalizedWorktreePaths(repo)).toContain(normalizedPath(preview));
        expect(existsSync(preview)).toBe(true);
        expect(readFileSync(sentinel)).toEqual(sentinelBytes);

        symlinkSync(primaryNodeModules, previewNodeModules, "junction");
        junctionCreated = true;

        // Prove the test has a real junction to the sentinel-bearing target before cleanup.
        expect(lstatSync(previewNodeModules).isSymbolicLink()).toBe(true);
        expect(realpathSync.native(previewNodeModules)).toBe(
          realpathSync.native(primaryNodeModules),
        );
        expect(readFileSync(join(previewNodeModules, "sentinel.txt"))).toEqual(sentinelBytes);

        const failures = cleanupPreviewWorktree(repo, preview, { initiallyRegistered: true });

        expect(failures).toEqual([]);
        expect(lstatExists(previewNodeModules)).toBe(false);
        expect(lstatExists(preview)).toBe(false);
        expect(
          normalizedWorktreePaths(repo).filter((path) => path === normalizedPath(preview)),
        ).toHaveLength(0);
        expect(existsSync(primaryNodeModules)).toBe(true);
        expect(readFileSync(sentinel)).toEqual(sentinelBytes);
      } catch (error) {
        testFailed = true;
        testError = error;
      }

      try {
        // Never recursively remove a tree while its junction may still lead to primary data.
        if (junctionCreated && lstatExists(previewNodeModules)) {
          if (!lstatSync(previewNodeModules).isSymbolicLink()) {
            throw new Error("fixture cleanup stopped: expected owned junction changed type");
          }
          rmdirSync(previewNodeModules);
          if (lstatExists(previewNodeModules)) {
            throw new Error("fixture cleanup stopped: owned junction remains");
          }
        }
        if (existsSync(sentinel)) {
          expect(readFileSync(sentinel)).toEqual(sentinelBytes);
        }
        if (lstatExists(preview)) {
          if (repoInitialized && normalizedWorktreePaths(repo).includes(normalizedPath(preview))) {
            git(repo, ["worktree", "remove", "--force", preview]);
          } else {
            rmSync(preview, { recursive: true, force: true });
          }
        }
        if (repoInitialized) git(repo, ["worktree", "prune"]);
        if (lstatExists(previewNodeModules)) {
          throw new Error("fixture cleanup stopped: preview node_modules still exists");
        }
        rmSync(root, { recursive: true, force: true });
      } catch (error) {
        cleanupFailed = true;
        cleanupError = error;
      }

      if (testFailed && cleanupFailed) {
        throw new AggregateError([testError, cleanupError], "fixture test and cleanup both failed");
      }
      if (testFailed) throw testError;
      if (cleanupFailed) throw cleanupError;
    },
  );
});
