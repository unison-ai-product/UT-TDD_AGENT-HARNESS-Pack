import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const now = "2026-12-11T12:00:00.000Z";

type ReapFacts = {
  targetPath: string;
  primary: boolean;
  registered: boolean;
  canonicalRoot: string;
  callerCwd: string;
  now: string;
  lease:
    | { state: "absent" }
    | { state: "valid"; pidAlive: boolean; startTimeMatches: boolean; updatedAt: string }
    | { state: "invalid" | "unreadable" };
  worktreeFiles: Array<{ path: string; mtime: string | "unreadable" }>;
};

type EvaluateReap = (
  facts: ReapFacts,
  record: undefined,
  state: "stale" | "merged",
  context: { now: string },
) => { allow: true; mergedClean: boolean } | { allow: false; reason: string };

function isMissingContractModule(error: unknown, suffix: string): boolean {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "ERR_MODULE_NOT_FOUND") {
    return false;
  }
  const missingTarget = error.message.split(" imported from ", 1)[0]?.replaceAll("\\", "/");
  return (
    missingTarget?.includes("Cannot find module") === true &&
    missingTarget.endsWith(`/src/runtime/worktree-retention/${suffix}`)
  );
}

async function evaluator(): Promise<EvaluateReap | undefined> {
  const path = "../src/runtime/worktree-retention/domain/index.ts";
  let mod: { evaluateReap?: EvaluateReap };
  try {
    mod = (await import(/* @vite-ignore */ path)) as { evaluateReap?: EvaluateReap };
  } catch (error) {
    if (isMissingContractModule(error, "domain/index.ts")) return undefined;
    throw error;
  }
  return typeof mod.evaluateReap === "function" ? mod.evaluateReap : undefined;
}

type ReapWorktree = (input: {
  fixtureRoot: string;
  repositoryRoot: string;
  targetPath: string;
  state: "merged";
  record: { mergedAt: string };
  now: string;
}) => Promise<void>;

async function reapWorktree(): Promise<ReapWorktree | undefined> {
  const path = "../src/runtime/worktree-retention/application/index.ts";
  let mod: { reapWorktree?: ReapWorktree };
  try {
    mod = (await import(/* @vite-ignore */ path)) as { reapWorktree?: ReapWorktree };
  } catch (error) {
    if (isMissingContractModule(error, "application/index.ts")) return undefined;
    throw error;
  }
  return typeof mod.reapWorktree === "function" ? mod.reapWorktree : undefined;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

function gitWithIdentity(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "UT-TDD fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "UT-TDD fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
  }).trim();
}

function snapshotFiles(root: string): Map<string, string> {
  const result = new Map<string, string>();
  const visit = (directory: string) => {
    for (const info of readdirSync(directory, { withFileTypes: true })) {
      const name = info.name;
      const path = join(directory, name);
      if (info.isDirectory()) visit(path);
      else if (name === ".git" && directory === root) continue;
      else if (info.isFile())
        result.set(
          relative(root, path).replaceAll("\\", "/"),
          readFileSync(path).toString("base64"),
        );
    }
  };
  visit(root);
  return result;
}

function ageWorktreeFiles(root: string): void {
  const stableTime = new Date(Date.parse(now) - 7 * 60 * 60 * 1000);
  const visit = (directory: string) => {
    for (const info of readdirSync(directory, { withFileTypes: true })) {
      const name = info.name;
      const path = join(directory, name);
      if (info.isDirectory()) visit(path);
      else if (info.isFile() && name !== ".git") utimesSync(path, stableTime, stableTime);
    }
  };
  visit(root);
}

function createDirtyWorktreeFixture(): {
  root: string;
  primary: string;
  target: string;
  before: Map<string, string>;
} {
  const temp = resolve(tmpdir());
  const root = resolve(mkdtempSync(join(temp, "ut-tdd-worktree-retention-")));
  if (!root.startsWith(`${temp}${process.platform === "win32" ? "\\" : "/"}`)) {
    throw new Error("fixture root escaped the operating system temporary directory");
  }
  try {
    const primary = join(root, "primary");
    const target = join(root, "target");
    const origin = join(root, "origin.git");
    git(root, "init", "--bare", "--quiet", origin);
    mkdirSync(primary);
    git(primary, "init", "--quiet", "-b", "main");
    git(primary, "config", "user.name", "UT-TDD fixture");
    git(primary, "config", "user.email", "fixture@example.invalid");
    git(primary, "config", "core.autocrlf", "true");
    writeFileSync(join(primary, ".gitignore"), ".ut-tdd/state/\n");
    mkdirSync(join(primary, ".ut-tdd", "state"), { recursive: true });
    writeFileSync(join(primary, ".ut-tdd", "state", "runtime.json"), "ignored before branch\n");
    writeFileSync(join(primary, "partial.txt"), "A\n");
    writeFileSync(join(primary, "deleted.txt"), "delete me\n");
    writeFileSync(join(primary, "mixed.txt"), Buffer.from([0x61, 0x0d, 0x0a, 0x62, 0x0a]));
    git(primary, "add", "--all");
    gitWithIdentity(primary, "commit", "--quiet", "-m", "fixture base");
    git(primary, "remote", "add", "origin", origin);
    git(primary, "push", "--quiet", "--set-upstream", "origin", "main");
    git(primary, "fetch", "--quiet", "origin");
    expect(git(primary, "rev-parse", "origin/main")).toBe(git(primary, "rev-parse", "HEAD"));
    git(primary, "worktree", "add", "--quiet", "-b", "feature/fixture", target, "HEAD");

    writeFileSync(join(target, "partial.txt"), "B staged\n");
    git(target, "add", "partial.txt");
    writeFileSync(join(target, "partial.txt"), "C worktree\n");
    rmSync(join(target, "deleted.txt"));
    writeFileSync(join(target, "mixed.txt"), Buffer.from([0x78, 0x0d, 0x0a, 0x79, 0x0a]));
    writeFileSync(join(target, "日本 語.txt"), Buffer.from([0xff, 0x00, 0x0d, 0x0a]));
    mkdirSync(join(target, "nested", "untracked"), { recursive: true });
    writeFileSync(
      join(target, "nested", "untracked", "space name.bin"),
      Buffer.from([0x00, 0xfe, 0x0a]),
    );
    mkdirSync(join(target, ".ut-tdd", "state"), { recursive: true });
    writeFileSync(join(target, ".ut-tdd", "state", "runtime.json"), "ignored changed\n");
    ageWorktreeFiles(target);
    return { root, primary, target, before: snapshotFiles(target) };
  } catch (error) {
    cleanupFixture(root);
    throw error;
  }
}

function cleanupFixture(root: string): void {
  const temp = resolve(tmpdir());
  const absolute = resolve(root);
  const prefix = `${temp}${process.platform === "win32" ? "\\" : "/"}`;
  if (absolute.startsWith(prefix) && basename(absolute).startsWith("ut-tdd-worktree-retention-")) {
    rmSync(absolute, { recursive: true, force: true });
  }
}

async function reapDirtyFixtureAndInspect() {
  const fixture = createDirtyWorktreeFixture();
  try {
    expect(resolve(dirname(fixture.target))).toBe(resolve(fixture.root));
    const targetCommonDir = resolve(
      fixture.target,
      git(fixture.target, "rev-parse", "--git-common-dir"),
    );
    const primaryCommonDir = resolve(
      fixture.primary,
      git(fixture.primary, "rev-parse", "--git-common-dir"),
    );
    expect(targetCommonDir).toBe(primaryCommonDir);
    const listedWorktrees = git(fixture.primary, "worktree", "list", "--porcelain")
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("worktree "))
      .map((line) => resolve(line.slice("worktree ".length)));
    expect(listedWorktrees).toContain(resolve(fixture.target));
    const headBefore = git(fixture.target, "rev-parse", "HEAD");
    const stagedBOid = git(fixture.target, "rev-parse", ":partial.txt");
    expect(git(fixture.target, "show", ":partial.txt")).toBe("B staged");
    const objectDirectoryRaw = git(fixture.primary, "rev-parse", "--git-path", "objects");
    const objectDirectory = isAbsolute(objectDirectoryRaw)
      ? objectDirectoryRaw
      : resolve(fixture.primary, objectDirectoryRaw);
    const stagedBLooseObject = join(objectDirectory, stagedBOid.slice(0, 2), stagedBOid.slice(2));
    expect(existsSync(stagedBLooseObject)).toBe(true);
    const indexPath = git(fixture.target, "rev-parse", "--git-path", "index");
    const indexBytesBefore = readFileSync(
      isAbsolute(indexPath) ? indexPath : resolve(fixture.target, indexPath),
    );
    const reap = await reapWorktree();
    expect(typeof reap).toBe("function");
    if (reap === undefined) return;
    await reap({
      fixtureRoot: fixture.root,
      repositoryRoot: fixture.primary,
      targetPath: fixture.target,
      state: "merged",
      record: { mergedAt: "2026-12-10T00:00:00.000Z" },
      now,
    });

    const commonDir = resolve(
      fixture.primary,
      git(fixture.primary, "rev-parse", "--git-common-dir"),
    );
    const trashRoot = join(commonDir, "ut-tdd-trash", "worktrees");
    const metaFiles = readdirSync(trashRoot).filter((name) => name.endsWith(".meta.json"));
    expect(metaFiles).toHaveLength(1);
    const metaFile = metaFiles[0];
    if (metaFile === undefined) throw new Error("fixture reap did not create a metadata file");
    const metaPath = join(trashRoot, metaFile);
    const entryName = metaFile.slice(0, -".meta.json".length);
    const trashPath = join(trashRoot, entryName);
    const copiedAdminIndex = join(trashRoot, `${entryName}.admin`, "index");
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as {
      original_path: string;
      head_oid: string;
      index_ref_oid: string;
      content_evidence: unknown;
    };
    expect(existsSync(fixture.target)).toBe(false);
    expect(meta.original_path).toBe(fixture.target);
    expect(meta.head_oid).toBe(headBefore);
    expect(meta.index_ref_oid).toMatch(/^[0-9a-f]{40}$/);
    expect(meta.content_evidence).toBeDefined();
    expect(snapshotFiles(trashPath)).toEqual(fixture.before);
    expect(readFileSync(copiedAdminIndex)).toEqual(indexBytesBefore);

    expect(existsSync(stagedBLooseObject)).toBe(true);
    const agedAt = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    utimesSync(stagedBLooseObject, agedAt, agedAt);
    expect(statSync(stagedBLooseObject).mtimeMs).toBeLessThan(
      Date.now() - 29 * 24 * 60 * 60 * 1000,
    );

    const refTree = git(fixture.primary, "rev-parse", `${meta.index_ref_oid}^{tree}`);
    expect(git(fixture.primary, "show", `${meta.index_ref_oid}:partial.txt`)).toBe("B staged");
    const indexRefs = git(
      fixture.primary,
      "for-each-ref",
      "--format=%(objectname)",
      "refs/ut-tdd/trash",
    )
      .split(/\r?\n/u)
      .filter(Boolean);
    expect(indexRefs).toContain(meta.index_ref_oid);
    git(fixture.primary, "gc", "--prune=now");
    expect(git(fixture.primary, "cat-file", "-e", `${meta.index_ref_oid}^{commit}`)).toBe("");
    expect(git(fixture.primary, "cat-file", "-e", stagedBOid)).toBe("");
    expect(git(fixture.primary, "rev-parse", `${meta.index_ref_oid}^{tree}`)).toBe(refTree);
  } finally {
    cleanupFixture(fixture.root);
  }
}

function facts(overrides: Partial<ReapFacts> = {}): ReapFacts {
  return {
    targetPath: "C:/dev/worker-384",
    primary: false,
    registered: true,
    canonicalRoot: "C:/dev",
    callerCwd: "C:/dev/UT-TDD-agent-harness",
    now,
    lease: { state: "absent" },
    worktreeFiles: [{ path: "C:/dev/worker-384/src/change.ts", mtime: "2026-12-11T05:59:59.000Z" }],
    ...overrides,
  };
}

describe("issue #384 first Red: worktree reap safety preconditions", () => {
  it.fails("CANDIDATE-U-WTLIFE-004: exactly 360 minutes remains blocked; 360m+1s is eligible", async () => {
    const evaluateReap = await evaluator();
    expect(typeof evaluateReap).toBe("function");
    if (evaluateReap === undefined) return;
    const exact = evaluateReap(
      facts({
        worktreeFiles: [{ path: "C:/dev/worker-384/a", mtime: "2026-12-11T06:00:00.000Z" }],
      }),
      undefined,
      "stale",
      { now },
    );
    expect(exact).toEqual({ allow: false, reason: "active_recently" });

    const older = evaluateReap(
      facts({
        worktreeFiles: [{ path: "C:/dev/worker-384/a", mtime: "2026-12-11T05:59:59.000Z" }],
      }),
      undefined,
      "stale",
      { now },
    );
    expect(older).toMatchObject({ allow: true });
  });

  it.fails("CANDIDATE-U-WTLIFE-013: a live matching lease denies reap regardless of old mtime", async () => {
    const evaluateReap = await evaluator();
    expect(typeof evaluateReap).toBe("function");
    if (evaluateReap === undefined) return;
    const result = evaluateReap(
      facts({
        lease: {
          state: "valid",
          pidAlive: true,
          startTimeMatches: true,
          updatedAt: "2026-12-10T00:00:00.000Z",
        },
        worktreeFiles: [{ path: "C:/dev/worker-384/a", mtime: "2026-12-10T00:00:00.000Z" }],
      }),
      undefined,
      "stale",
      { now },
    );
    expect(result).toEqual({ allow: false, reason: "lease_alive" });
  });

  it.fails("CANDIDATE-U-WTLIFE-013: absent lease is not proof of inactivity when mtime is recent", async () => {
    const evaluateReap = await evaluator();
    expect(typeof evaluateReap).toBe("function");
    if (evaluateReap === undefined) return;
    const result = evaluateReap(
      facts({
        worktreeFiles: [{ path: "C:/dev/worker-384/a", mtime: "2026-12-11T11:59:59.000Z" }],
      }),
      undefined,
      "stale",
      { now },
    );
    expect(result).toEqual({ allow: false, reason: "active_recently" });
  });

  it.fails("CANDIDATE-U-WTLIFE-013: malformed or unreadable lease fails closed as activity_unknown", async () => {
    const evaluateReap = await evaluator();
    expect(typeof evaluateReap).toBe("function");
    if (evaluateReap === undefined) return;
    const result = evaluateReap(facts({ lease: { state: "unreadable" } }), undefined, "stale", {
      now,
    });
    expect(result).toEqual({ allow: false, reason: "activity_unknown" });
  });

  it.fails("CANDIDATE-U-WTLIFE-014: primary, unregistered, and external roots are typed denials", async () => {
    const evaluateReap = await evaluator();
    expect(typeof evaluateReap).toBe("function");
    if (evaluateReap === undefined) return;
    const cases: Array<[ReapFacts, string]> = [
      [facts({ primary: true }), "protected_target"],
      [facts({ registered: false }), "protected_target"],
      [facts({ targetPath: "D:/outside/worker-384" }), "protected_target"],
    ];
    for (const [input, reason] of cases) {
      expect(evaluateReap(input, undefined, "stale", { now })).toEqual({ allow: false, reason });
    }
  });

  it.fails("CANDIDATE-U-WTLIFE-045: unreadable file mtime denies as activity_unknown", async () => {
    const evaluateReap = await evaluator();
    expect(typeof evaluateReap).toBe("function");
    if (evaluateReap === undefined) return;
    const result = evaluateReap(
      facts({ worktreeFiles: [{ path: "C:/dev/worker-384/a", mtime: "unreadable" }] }),
      undefined,
      "stale",
      { now },
    );
    expect(result).toEqual({ allow: false, reason: "activity_unknown" });
  });

  it.fails("CANDIDATE-U-WTLIFE-042 reap-side subset: records meta, preserves bytes, and protects staged B from GC", async () => {
    await reapDirtyFixtureAndInspect();
  });
});
