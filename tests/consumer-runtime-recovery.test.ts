import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import {
  copyRuntimeUpdateInstallerCase,
  removeRuntimeUpdateFixtureTree,
  runtimeUpdateActivePointer,
  snapshotRuntimeUpdateTree,
} from "./support/consumer-runtime-update-fixture.ts";
import { createSetupRefreshHarness } from "./support/consumer-setup-refresh-harness.ts";
import { describe, heavyAfterAll, heavyBeforeAll } from "./support/hook-bounds.ts";

const runtimeOf = (root: string) => join(root, ".ut-tdd", "runtime");
const historyOf = (root: string) =>
  readFileSync(join(runtimeUpdateActivePointer(root).bundlePath, "history.jsonl"), "utf8")
    .trim()
    .split("\n").length;

function leaveLock(root: string, owner?: { pid: number; host: string }): string {
  const lock = join(runtimeOf(root), "locks", "ut-tdd.lock");
  mkdirSync(lock, { recursive: true });
  if (owner) writeFileSync(join(lock, "owner-0.json"), JSON.stringify(owner));
  return lock;
}

function overwrite(path: string, text: string): void {
  chmodSync(path, 0o644);
  writeFileSync(path, text);
}

describe("consumer runtime recovery (B11 / B12)", () => {
  let harness: Awaited<ReturnType<typeof createSetupRefreshHarness>>;
  heavyBeforeAll("pack", async () => {
    harness = await createSetupRefreshHarness();
  });
  heavyAfterAll("teardown", () => harness?.remove());

  /** 導入済みの consumer を 1 つ作り、終わったら消す。 */
  async function withInstalled(
    check: (input: { root: string; consumerRoot: string }) => Promise<void>,
  ): Promise<void> {
    const testCase = copyRuntimeUpdateInstallerCase(harness.fixture);
    try {
      await harness.install(harness.fixture, testCase);
      await check(testCase);
    } finally {
      removeRuntimeUpdateFixtureTree(testCase.root);
    }
  }

  it("CANDIDATE-U-RTRECOV-003: an update interrupted before the pointer switch completes on rerun", async () => {
    await harness.run({
      beforeUpdate: async ({ consumerRoot, nextFixture, priorPointer }) => {
        // 同じ Release を別の consumer へ入れて、operation の directory 名を得る。
        const probe = copyRuntimeUpdateInstallerCase(harness.fixture);
        let operation = "";
        try {
          await harness.install(nextFixture, probe);
          operation = readdirSync(join(runtimeOf(probe.consumerRoot), "bundles"))[0] ?? "";
        } finally {
          removeRuntimeUpdateFixtureTree(probe.root);
        }
        expect(operation).toMatch(/^packrt-/);
        const dead = spawnSync(process.execPath, ["-e", ""], { windowsHide: true }).pid;
        leaveLock(consumerRoot, { pid: dead, host: hostname() });
        const stage = join(runtimeOf(consumerRoot), "staging", operation, "attempt-1");
        mkdirSync(stage, { recursive: true });
        // どちらも公開の前に読み取り専用になる。
        writeFileSync(join(stage, "marker.json"), "{", { mode: 0o444 });
        writeFileSync(
          join(runtimeOf(consumerRoot), "activation", `.active-${operation}-1.tmp`),
          "{",
          { mode: 0o444 },
        );
        // Windows の置き換えの直前に落ちた形。
        chmodSync(priorPointer.path, 0o644);
      },
      afterUpdate: ({ consumerRoot, nextPointer }) => {
        expect(readdirSync(join(runtimeOf(consumerRoot), "locks"))).toEqual([]);
        expect(readdirSync(dirname(nextPointer.path))).toEqual(["active.json"]);
        expect(statSync(nextPointer.path).mode & 0o222).toBe(0);
        expect(historyOf(consumerRoot)).toBe(2);
      },
    });
  });

  it.each([
    ["live", () => ({ pid: process.pid, host: hostname() })],
    ["unknown", () => undefined],
  ])("CANDIDATE-U-RTRECOV-004: a lock with a %s holder stops the update without touching the tree", async (_name, owner) => {
    let before: string[] = [];
    await harness.run({
      beforeUpdate: ({ consumerRoot }) => {
        leaveLock(consumerRoot, owner());
        before = snapshotRuntimeUpdateTree(consumerRoot);
      },
      expectUpdateError: (error, { consumerRoot }) => {
        expect(String(error)).toContain("consumer_runtime_lock_busy");
        expect(String(error)).toContain("ut-tdd.lock");
        expect(snapshotRuntimeUpdateTree(consumerRoot)).toEqual(before);
      },
    });
  });

  it("CANDIDATE-U-RTRECOV-005: a moved consumer is rebuilt from the same Release and keeps the old bundle", async () => {
    await withInstalled(async ({ root, consumerRoot }) => {
      const moved = join(root, "moved");
      renameSync(consumerRoot, moved);
      const [operation = ""] = readdirSync(join(runtimeOf(moved), "bundles"));
      const [oldBundle = ""] = readdirSync(join(runtimeOf(moved), "bundles", operation));
      const oldTree = snapshotRuntimeUpdateTree(
        join(runtimeOf(moved), "bundles", operation, oldBundle),
      );
      expect(await harness.install(harness.fixture, { consumerRoot: moved })).toMatchObject({
        status: "installed",
      });
      const pointer = runtimeUpdateActivePointer(moved);
      expect(pointer.bundlePath).toContain("attempt-2-");
      expect(historyOf(moved)).toBe(1);
      expect(
        snapshotRuntimeUpdateTree(join(runtimeOf(moved), "bundles", operation, oldBundle)),
      ).toEqual(oldTree);
      expect(existsSync(consumerRoot)).toBe(false);
      expect(await harness.install(harness.fixture, { consumerRoot: moved })).toMatchObject({
        status: "already-installed",
      });
    });
  });

  it("CANDIDATE-U-RTRECOV-006: rebuilding a copy does not write to the original", async () => {
    await withInstalled(async ({ root, consumerRoot }) => {
      const copied = join(root, "copied");
      cpSync(consumerRoot, copied, { recursive: true });
      const original = snapshotRuntimeUpdateTree(consumerRoot);
      expect(await harness.install(harness.fixture, { consumerRoot: copied })).toMatchObject({
        status: "installed",
      });
      expect(snapshotRuntimeUpdateTree(consumerRoot)).toEqual(original);
    });
  });

  it("CANDIDATE-U-RTRECOV-007: refuses to rebuild when product or generation cannot be confirmed", async () => {
    for (const breakManifest of [
      () => "{",
      (text: string) => text.replaceAll('"product_id":"ut-tdd"', '"product_id":"other"'),
    ]) {
      await withInstalled(async ({ consumerRoot }) => {
        const path = join(
          runtimeUpdateActivePointer(consumerRoot).bundlePath,
          "bundle-manifest.json",
        );
        const text = readFileSync(path, "utf8");
        const broken = breakManifest(text);
        expect(broken).not.toBe(text);
        overwrite(path, broken);
        const before = snapshotRuntimeUpdateTree(consumerRoot);
        await expect(harness.install(harness.fixture, { consumerRoot })).rejects.toThrow(
          /consumer_runtime_(identity|receipt)_mismatch/,
        );
        expect(snapshotRuntimeUpdateTree(consumerRoot)).toEqual(before);
      });
    }
  });

  it("CANDIDATE-U-RTRECOV-008: the record schema check still uses the replaced generation", async () => {
    await withInstalled(async ({ root, consumerRoot }) => {
      const directory = join(runtimeOf(consumerRoot), "record-schema");
      const [snapshot = ""] = readdirSync(directory);
      overwrite(join(directory, snapshot), "{");
      const moved = join(root, "moved");
      renameSync(consumerRoot, moved);
      const before = snapshotRuntimeUpdateTree(moved);
      await expect(harness.install(harness.fixture, { consumerRoot: moved })).rejects.toThrow(
        /record-schema-snapshot-invalid|consumer_runtime_record_schema_incompatible/,
      );
      expect(snapshotRuntimeUpdateTree(moved)).toEqual(before);
    });
  });
});
