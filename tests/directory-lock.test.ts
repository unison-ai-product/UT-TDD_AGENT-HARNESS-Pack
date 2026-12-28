import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireNodePublishLease } from "../src/runtime/node-publish-lease.ts";
import {
  acquireDirectoryLock,
  DirectoryLockBusyError,
  releaseDirectoryLock,
} from "../src/shared/directory-lock.ts";

/** 終了済みの process の pid。 */
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
  if (!child.pid) throw new Error("dead pid fixture did not start");
  return child.pid;
}

describe("directory lock (CANDIDATE-U-RTRECOV-001/002)", () => {
  let root = "";
  let lock = "";
  const leave = (index: number, owner: unknown) => {
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, `owner-${index}.json`), JSON.stringify(owner));
  };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ut-tdd-directory-lock-"));
    lock = join(root, "x.lock");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("CANDIDATE-U-RTRECOV-001: a lock left by dead processes is taken over, repeatedly", () => {
    const pid = deadPid();
    leave(0, { pid, host: hostname(), token: "a" });
    leave(1, { pid, host: hostname(), token: "b" });
    acquireDirectoryLock(lock);
    expect(readdirSync(lock).sort()).toEqual(["owner-0.json", "owner-1.json", "owner-2.json"]);
    expect(() => acquireDirectoryLock(lock)).toThrow(DirectoryLockBusyError);
    releaseDirectoryLock(lock);
    expect(existsSync(lock)).toBe(false);
  });

  it.each([
    ["a live holder", () => ({ pid: process.pid, host: hostname() })],
    ["another host", () => ({ pid: deadPid(), host: `${hostname()}-other` })],
    ["an unreadable record", () => "broken"],
  ])("CANDIDATE-U-RTRECOV-002: keeps a lock held by %s", (_name, owner) => {
    leave(0, owner());
    expect(() => acquireDirectoryLock(lock)).toThrow(DirectoryLockBusyError);
    expect(readdirSync(lock)).toEqual(["owner-0.json"]);
  });

  it("CANDIDATE-U-RTRECOV-002: keeps a lock without any owner and says how to clear it", () => {
    mkdirSync(lock);
    expect(() => acquireDirectoryLock(lock)).toThrow(/holder unknown.*remove this directory/);
    expect(readdirSync(lock)).toEqual([]);
  });

  it("CAND-NODEBOOT-013: a dead publisher's lease is taken over, a live one stays busy", () => {
    leave(0, { pid: deadPid(), host: hostname(), token: "a" });
    acquireNodePublishLease(lock);
    expect(() => acquireNodePublishLease(lock)).toThrow(/publish-lease-busy/);
    releaseDirectoryLock(lock);
    expect(() => acquireNodePublishLease(join(root, "missing", "x.lock"))).toThrow(
      /publish-lease-unavailable/,
    );
  });
});
