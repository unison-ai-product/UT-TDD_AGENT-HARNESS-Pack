import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { expect } from "vitest";

import { detachLinksBeforeRemove, type LinkOps } from "../../src/runtime/safe-remove.ts";

const now = "2026-12-11T12:00:00.000Z";
const junctionName = "node_modules";

function canonicalTempRoot(): string {
  return resolve(realpathSync.native(tmpdir()));
}

interface JunctionFixture {
  root: string;
  primary: string;
  target: string;
  junction: string;
  sentinel: string;
  sentinelBytes: Buffer;
  before: Map<string, string>;
}

export type ReapWorktree = (input: {
  fixtureRoot: string;
  repositoryRoot: string;
  targetPath: string;
  state: "merged";
  record: { mergedAt: string };
  now: string;
}) => Promise<void>;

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
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.name !== ".git" && entry.isFile()) {
        result.set(
          relative(root, path).replaceAll("\\", "/"),
          readFileSync(path).toString("base64"),
        );
      }
    }
  };
  visit(root);
  return result;
}

function cleanupFixture(root: string): void {
  const temp = canonicalTempRoot();
  const absolute = resolve(root);
  const prefix = `${temp}${process.platform === "win32" ? "\\" : "/"}`;
  if (
    !absolute.startsWith(prefix) ||
    !basename(absolute).startsWith("ut-tdd-worktree-junction-") ||
    realpathSync.native(absolute).toLowerCase() !== absolute.toLowerCase()
  ) {
    throw new Error(`fixture cleanup refused outside its dedicated temp root: ${absolute}`);
  }

  const detachFixtureLinks = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        rmdirSync(path);
        if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) {
          throw new Error(`fixture cleanup stopped: link remains at ${path}`);
        }
      } else if (entry.isDirectory()) {
        detachFixtureLinks(path);
      }
    }
  };
  detachFixtureLinks(absolute);
  rmSync(absolute, { recursive: true, force: true });
}

function createJunctionFixture(): JunctionFixture {
  const temp = canonicalTempRoot();
  const root = resolve(mkdtempSync(join(temp, "ut-tdd-worktree-junction-")));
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
    writeFileSync(join(primary, ".gitignore"), "node_modules/\n.ut-tdd/state/\n");
    mkdirSync(join(primary, ".ut-tdd", "state"), { recursive: true });
    writeFileSync(join(primary, ".ut-tdd", "state", "runtime.json"), "ignored fixture state\n");
    writeFileSync(join(primary, "tracked.txt"), "fixture worktree bytes\r\n");
    git(primary, "add", "--all");
    gitWithIdentity(primary, "commit", "--quiet", "-m", "fixture base");
    git(primary, "remote", "add", "origin", origin);
    git(primary, "push", "--quiet", "--set-upstream", "origin", "main");
    git(primary, "fetch", "--quiet", "origin");
    expect(git(primary, "rev-parse", "origin/main")).toBe(git(primary, "rev-parse", "HEAD"));
    git(primary, "worktree", "add", "--quiet", "-b", "feature/junction-fixture", target, "HEAD");

    const stableTime = new Date(Date.parse(now) - 7 * 60 * 60 * 1000);
    utimesSync(join(target, ".gitignore"), stableTime, stableTime);
    utimesSync(join(target, "tracked.txt"), stableTime, stableTime);
    const primaryNodeModules = join(primary, "node_modules");
    const junction = join(target, junctionName);
    const sentinel = join(primaryNodeModules, "s5-sentinel.txt");
    const sentinelBytes = Buffer.from("isolated primary sentinel\r\n", "utf8");
    mkdirSync(primaryNodeModules);
    writeFileSync(sentinel, sentinelBytes);
    symlinkSync(primaryNodeModules, junction, "junction");
    expect(lstatSync(junction).isSymbolicLink()).toBe(true);
    expect(realpathSync.native(junction)).toBe(realpathSync.native(primaryNodeModules));
    expect(readFileSync(join(junction, "s5-sentinel.txt"))).toEqual(sentinelBytes);
    return {
      root,
      primary,
      target,
      junction,
      sentinel,
      sentinelBytes,
      before: snapshotFiles(target),
    };
  } catch (error) {
    cleanupFixture(root);
    throw error;
  }
}

function assertSafeMovedJunction(fixture: JunctionFixture, moved: string): void {
  expect(existsSync(fixture.target)).toBe(false);
  const movedStat = lstatSync(moved, { throwIfNoEntry: false });
  expect(movedStat).toBeDefined();
  expect(movedStat?.isDirectory()).toBe(true);
  expect(movedStat?.isSymbolicLink()).toBe(false);
  expect(lstatSync(join(moved, junctionName), { throwIfNoEntry: false })).toBeUndefined();
  expect(snapshotFiles(moved)).toEqual(fixture.before);
  expect(readFileSync(fixture.sentinel)).toEqual(fixture.sentinelBytes);
}

function safeRemoveOps(observations?: string[]): LinkOps {
  return {
    lstatIsLink(path) {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      const isLink = stat?.isSymbolicLink() ?? false;
      observations?.push(
        `${basename(path)}:${stat === undefined ? "absent" : isLink ? "link" : "present"}`,
      );
      return stat === undefined ? undefined : isLink;
    },
    unlinkLink(path) {
      rmdirSync(path);
      observations?.push("unlink");
    },
    listChildren(path) {
      return readdirSync(path);
    },
  };
}

export function calibrateJunctionMoveOrder(): void {
  const fixture = createJunctionFixture();
  try {
    const observations: string[] = [];
    detachLinksBeforeRemove(fixture.target, safeRemoveOps(observations));
    expect(lstatSync(fixture.junction, { throwIfNoEntry: false })).toBeUndefined();
    observations.push("absence-confirmed");
    const moved = join(fixture.root, "target-moved");
    renameSync(fixture.target, moved);
    observations.push("rename");
    expect(observations.indexOf("node_modules:absent")).toBeGreaterThan(
      observations.indexOf("unlink"),
    );
    expect(observations.indexOf("rename")).toBeGreaterThan(
      observations.indexOf("absence-confirmed"),
    );
    assertSafeMovedJunction(fixture, moved);
  } finally {
    cleanupFixture(fixture.root);
  }
}

export function calibrateJunctionMutation(mode: "unlink-failed" | "absence-unconfirmed"): void {
  const fixture = createJunctionFixture();
  try {
    const ops: LinkOps = {
      ...safeRemoveOps(),
      unlinkLink() {
        if (mode === "unlink-failed") throw new Error("fixture_unlink_denied");
        // Mutation fixture reports success without removing the real junction.
      },
    };
    expect(() => detachLinksBeforeRemove(fixture.target, ops)).toThrow(
      mode === "unlink-failed" ? "safe_remove_unlink_failed:" : "safe_remove_link_remains:",
    );
    expect(lstatSync(fixture.junction).isSymbolicLink()).toBe(true);
    const moved = join(fixture.root, "target-mutated");
    renameSync(fixture.target, moved);
    expect(() => assertSafeMovedJunction(fixture, moved)).toThrow();
    expect(existsSync(moved)).toBe(true);
    expect(lstatSync(moved).isDirectory()).toBe(true);
    expect(lstatSync(moved).isSymbolicLink()).toBe(false);
    expect(existsSync(fixture.target)).toBe(false);
    expect(snapshotFiles(moved)).toEqual(fixture.before);
    expect(readFileSync(fixture.sentinel)).toEqual(fixture.sentinelBytes);
  } finally {
    cleanupFixture(fixture.root);
  }
}

export async function runConsumerReapJunctionRed(reap: ReapWorktree | undefined): Promise<void> {
  const fixture = createJunctionFixture();
  try {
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
    if (metaFile === undefined) throw new Error("fixture reap did not create metadata");
    assertSafeMovedJunction(fixture, join(trashRoot, metaFile.slice(0, -".meta.json".length)));
    expect(existsSync(fixture.primary)).toBe(true);
  } finally {
    cleanupFixture(fixture.root);
  }
}
