import { spawnSync } from "node:child_process";
import { rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  gitFixture,
  interruptWorkGuardStatus,
  workGuardEntrypoints,
  workGuardInput,
} from "./support/runtime-hook-git-fixture.ts";

// This process budget covers a full fixture CLI startup, without the host's hook timer.
const parityProcessTimeoutMs = 60_000;
const parityCaseTimeoutMs = 2 * parityProcessTimeoutMs + 10_000;

const statusCases = [
  ["staged", "staged.txt", "M  staged.txt"],
  ["unstaged", "unstaged.txt", " M unstaged.txt"],
  ["untracked", "new.txt", "?? new.txt"],
  ["rename", "moved.txt", "R  rename.txt -> moved.txt"],
  ["deletion", "removed.txt", " D removed.txt"],
  ["same-size immediate rewrite", "rapid.txt", " M rapid.txt"],
] as const;

describe("work-guard decisions for real Git porcelain", () => {
  let fixture: ReturnType<typeof gitFixture>;

  beforeAll(() => {
    fixture = gitFixture();
    const { git, repo } = fixture;
    for (const path of [
      "staged.txt",
      "unstaged.txt",
      "rename.txt",
      "removed.txt",
      "rapid.txt",
      "clean.txt",
    ]) {
      writeFileSync(join(repo, path), path === "rapid.txt" ? "before\n" : "original\n");
    }
    git(["add", "-A"]);
    git(["commit", "-qm", "fixture baseline"]);
    const beforeSize = statSync(join(repo, "rapid.txt")).size;
    writeFileSync(join(repo, "rapid.txt"), "after!\n");
    expect(statSync(join(repo, "rapid.txt")).size).toBe(beforeSize);

    writeFileSync(join(repo, "staged.txt"), "staged modification\n");
    git(["add", "--", "staged.txt"]);
    writeFileSync(join(repo, "unstaged.txt"), "working tree modification\n");
    writeFileSync(join(repo, "new.txt"), "untracked file\n");
    git(["mv", "--", "rename.txt", "moved.txt"]);
    rmSync(join(repo, "removed.txt"));

    const baseline = git(["status", "--porcelain"]).split(/\r?\n/);
    expect(baseline.sort()).toEqual(statusCases.map(([, , row]) => row).sort());
  });

  afterAll(() => fixture?.cleanup());

  function decide(args: readonly string[], path: string) {
    const { repo, env } = fixture;
    const result = spawnSync(process.execPath, args, {
      cwd: repo,
      env,
      input: workGuardInput(path),
      encoding: "utf8",
      timeout: parityProcessTimeoutMs,
      windowsHide: true,
    });
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    return result;
  }

  it.each(statusCases)(
    "CANDIDATE-U-HGIT-001 denies a foreign %s edit in both entrypoints",
    (_case, path) => {
      for (const args of Object.values(workGuardEntrypoints)) {
        const result = decide(args, path);
        expect(result.status, result.stderr).toBe(2);
        expect(result.stderr).toContain("[ut-tdd-work-guard] BLOCK:");
        expect(result.stderr).toContain(path);
      }
    },
    parityCaseTimeoutMs,
  );

  it(
    "keeps clean paths and the original rename path allowed",
    () => {
      for (const args of Object.values(workGuardEntrypoints)) {
        expect(decide(args, "clean.txt").status).toBe(0);
        expect(decide(args, "rename.txt").status).toBe(0);
      }
    },
    2 * parityCaseTimeoutMs,
  );
});

describe.skipIf(process.platform !== "win32")("interrupted work-guard Git child on Windows", () => {
  let observation: Awaited<ReturnType<typeof interruptWorkGuardStatus>>;

  beforeAll(async () => {
    observation = await interruptWorkGuardStatus();
  }, 60_000);

  it("CANDIDATE-U-HGIT-002 rejects optional index lock residue and preserves immediate git add (#1909)", () => {
    expect(observation).toEqual({ lockStayed: false, addStatus: 0 });
  });
});
