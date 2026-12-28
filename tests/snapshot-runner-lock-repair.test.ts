import { describe } from "vitest";
import {
  acquireSnapshotLock,
  type SnapshotLockRecord,
} from "../src/runtime/snapshot-runner-lock.ts";
import { greenOracle } from "./support/red-pair.ts";
import { lineKind, lockPath, makeLockHarness, rec } from "./support/snapshot-lock-fake.ts";

describe("snapshot runner lock: in-flight tmp repair", () => {
  greenOracle("CANDIDATE-U-SNAPLOCK-035: repair only tmp for a valid waiting claim", (t) => {
    let valid: ReturnType<typeof makeLockHarness>;
    valid = makeLockHarness({
      maxWaitMs: 2000,
      onSleep: () => {
        valid.fs.seedReleased(1);
        valid.fs.removeDir("tmp");
      },
    });
    const holder = rec("holder", { gen: 1 });
    valid.fs.seedGen(1, holder);
    const acquired = acquireSnapshotLock(valid.options, valid.deps);
    t.expect(acquired.kind).toBe("acquired");
    t.expect(acquired.kind === "acquired" ? acquired.generation : undefined).toBe(2);
    const tmpMkdirs = valid.fs.ops.filter(
      (op) => op.name === "mkdir" && op.path === lockPath("tmp"),
    );
    t.expect(tmpMkdirs.map((op) => op.recursive)).toEqual([true, false]);
    t.expect(valid.fs.text("gen-1.json")).toBe(JSON.stringify(holder));

    let missingClaim: ReturnType<typeof makeLockHarness>;
    missingClaim = makeLockHarness({
      maxWaitMs: 2000,
      onSleep: () => {
        const selfQueue = missingClaim.fs.queueKeys()[0];
        if (selfQueue) missingClaim.fs.files.delete(selfQueue);
        missingClaim.fs.seedReleased(1);
        missingClaim.fs.removeDir("tmp");
      },
    });
    missingClaim.fs.seedGen(1, rec("holder", { gen: 1 }));
    const denied = acquireSnapshotLock(missingClaim.options, missingClaim.deps);
    t.expect(denied.kind).toBe("unavailable");
    t.expect(denied.kind === "unavailable" ? denied.reason : undefined).toBe("ENOENT");
    t.expect(
      missingClaim.fs.ops.filter((op) => op.name === "mkdir" && op.path === lockPath("tmp")),
    ).toHaveLength(1);
    t.expect(missingClaim.fs.generationCreations()).toHaveLength(0);

    let missingQueue: ReturnType<typeof makeLockHarness>;
    missingQueue = makeLockHarness({
      maxWaitMs: 2000,
      onSleep: () => {
        missingQueue.fs.seedReleased(1);
        missingQueue.fs.removeDir("queue");
        missingQueue.fs.removeDir("tmp");
      },
    });
    missingQueue.fs.seedGen(1, rec("holder", { gen: 1 }));
    const noParent = acquireSnapshotLock(missingQueue.options, missingQueue.deps);
    t.expect(noParent.kind).toBe("unavailable");
    t.expect(missingQueue.fs.hasDir("queue")).toBe(false);
    t.expect(missingQueue.fs.hasDir("tmp")).toBe(false);
    t.expect(
      missingQueue.fs.ops.filter((op) => op.name === "mkdir" && /\/(queue|tmp)$/.test(op.path)),
    ).toHaveLength(2);

    let newerLive: ReturnType<typeof makeLockHarness>;
    newerLive = makeLockHarness({
      maxWaitMs: 4000,
      onSleep: (elapsed) => {
        if (elapsed !== 2000) return;
        newerLive.fs.seedReleased(1);
        newerLive.fs.seedGen(2, rec("new-live", { gen: 2 }));
        newerLive.fs.removeDir("tmp");
      },
    });
    newerLive.fs.seedGen(1, rec("holder", { gen: 1 }));
    const waits = acquireSnapshotLock(newerLive.options, newerLive.deps);
    t.expect(waits.kind).toBe("busy");
    t.expect(
      newerLive.fs.ops.filter((op) => op.name === "mkdir" && op.path === lockPath("tmp")),
    ).toHaveLength(1);
    t.expect(newerLive.fs.generationCreations()).toHaveLength(0);

    const racedGeneration = makeLockHarness({ maxWaitMs: 2000 });
    racedGeneration.fs.seedGen(1, rec("released", { gen: 1 }));
    racedGeneration.fs.seedReleased(1);
    racedGeneration.fs.hookBefore("writeFile", /\/tmp\/[^/]+\.json$/, 2, () => {
      racedGeneration.fs.seedGen(2, rec("other-live", { gen: 2 }));
      racedGeneration.fs.removeDir("tmp");
    });
    const race = acquireSnapshotLock(racedGeneration.options, racedGeneration.deps);
    t.expect(race.kind).toBe("busy");
    t.expect(
      racedGeneration.fs.ops.filter((op) => op.name === "mkdir" && op.path === lockPath("tmp")),
    ).toHaveLength(1);

    const rejectRepair = (mutate: (h: ReturnType<typeof makeLockHarness>) => void) => {
      let h: ReturnType<typeof makeLockHarness>;
      h = makeLockHarness({
        maxWaitMs: 2000,
        onSleep: () => {
          mutate(h);
          if (h.fs.hasDir("queue")) h.fs.seedReleased(1);
          h.fs.removeDir("tmp");
        },
      });
      h.fs.seedGen(1, rec("holder", { gen: 1 }));
      const result = acquireSnapshotLock(h.options, h.deps);
      t.expect(result.kind).toBe("unavailable");
      t.expect(
        h.fs.ops.filter((op) => op.name === "mkdir" && op.path === lockPath("tmp")),
      ).toHaveLength(1);
      t.expect(h.fs.generationCreations()).toHaveLength(0);
    };
    rejectRepair((h) => h.fs.files.set(lockPath("gen-1.json"), "{"));
    rejectRepair((h) => h.fs.failOn(["readFile"], /\/gen-1\.json$/, "EACCES"));
    rejectRepair((h) => h.fs.files.delete(lockPath("gen-1.json")));
    rejectRepair((h) => {
      const key = h.fs.queueKeys()[0];
      if (key) {
        const own = JSON.parse(h.fs.files.get(key) ?? "null") as SnapshotLockRecord;
        h.fs.files.set(
          key,
          JSON.stringify({ ...own, runner: { ...own.runner, pid: own.runner.pid + 1 } }),
        );
      }
    });
    rejectRepair((h) => {
      const key = h.fs.queueKeys()[0];
      if (key) {
        const own = JSON.parse(h.fs.files.get(key) ?? "null") as SnapshotLockRecord;
        h.fs.files.set(
          key,
          JSON.stringify({ ...own, runner: { ...own.runner, startToken: "wrong" } }),
        );
      }
    });
    rejectRepair((h) => h.fs.removeLockDir());
  });

  greenOracle(
    "CANDIDATE-U-SNAPLOCK-036: repair only tmp before releasing the owned generation",
    (t) => {
      const valid = makeLockHarness();
      const acquired = acquireSnapshotLock(valid.options, valid.deps);
      if (acquired.kind !== "acquired") throw new Error("fixture did not acquire the lock");
      const owned = valid.fs.text("gen-1.json");
      valid.fs.removeDir("tmp");
      acquired.release();
      t.expect(valid.fs.has("released-1")).toBe(true);
      t.expect(valid.fs.text("gen-1.json")).toBe(owned);
      t.expect(valid.lines.map(lineKind)).not.toContain("release-failed");
      t.expect(
        valid.fs.ops
          .filter((op) => op.name === "mkdir" && op.path === lockPath("tmp"))
          .map((op) => op.recursive),
      ).toEqual([true, false]);

      const wrongOwner = makeLockHarness();
      const wrong = acquireSnapshotLock(wrongOwner.options, wrongOwner.deps);
      if (wrong.kind !== "acquired") throw new Error("fixture did not acquire the lock");
      wrongOwner.fs.seedGen(1, rec("other-owner", { gen: 1 }));
      wrongOwner.fs.removeDir("tmp");
      wrong.release();
      t.expect(wrongOwner.fs.has("released-1")).toBe(false);
      t.expect(wrongOwner.lines.map(lineKind)).toContain("release-failed");
      t.expect(
        wrongOwner.fs.ops.filter((op) => op.name === "mkdir" && op.path === lockPath("tmp")),
      ).toHaveLength(1);

      const alreadyReleased = makeLockHarness();
      const twice = acquireSnapshotLock(alreadyReleased.options, alreadyReleased.deps);
      if (twice.kind !== "acquired") throw new Error("fixture did not acquire the lock");
      twice.release();
      alreadyReleased.fs.removeDir("tmp");
      twice.release();
      t.expect(alreadyReleased.fs.has("released-1")).toBe(true);
      t.expect(alreadyReleased.lines.map(lineKind)).not.toContain("release-failed");
      t.expect(
        alreadyReleased.fs.ops.filter((op) => op.name === "mkdir" && op.path === lockPath("tmp")),
      ).toHaveLength(1);

      const missingQueue = makeLockHarness();
      const noQueue = acquireSnapshotLock(missingQueue.options, missingQueue.deps);
      if (noQueue.kind !== "acquired") throw new Error("fixture did not acquire the lock");
      missingQueue.fs.removeDir("queue");
      missingQueue.fs.removeDir("tmp");
      noQueue.release();
      t.expect(missingQueue.fs.hasDir("queue")).toBe(false);
      t.expect(missingQueue.fs.hasDir("tmp")).toBe(false);
      t.expect(missingQueue.fs.has("released-1")).toBe(false);
      t.expect(missingQueue.lines.map(lineKind)).toContain("release-failed");

      const rejectReleaseRepair = (mutate: (h: ReturnType<typeof makeLockHarness>) => void) => {
        const h = makeLockHarness();
        const result = acquireSnapshotLock(h.options, h.deps);
        if (result.kind !== "acquired") throw new Error("fixture did not acquire the lock");
        mutate(h);
        h.fs.removeDir("tmp");
        result.release();
        t.expect(h.fs.has("released-1")).toBe(false);
        t.expect(h.lines.map(lineKind)).toContain("release-failed");
        t.expect(
          h.fs.ops.filter((op) => op.name === "mkdir" && op.path === lockPath("tmp")),
        ).toHaveLength(1);
      };
      rejectReleaseRepair((h) => h.fs.files.delete(lockPath("gen-1.json")));
      rejectReleaseRepair((h) => h.fs.seedGen(1, rec("other", { gen: 1 })));
      rejectReleaseRepair((h) => h.fs.removeLockDir());
    },
  );
  greenOracle("CANDIDATE-U-SNAPLOCK-037: new acquisition keeps full prepare", (t) => {
    const h = makeLockHarness();
    h.fs.seedGen(1, rec("previous", { gen: 1 }));
    h.fs.seedReleased(1);
    t.expect(h.fs.hasDir("tmp")).toBe(false);
    const acquired = acquireSnapshotLock(h.options, h.deps);
    t.expect(acquired.kind).toBe("acquired");
    t.expect(acquired.kind === "acquired" ? acquired.generation : undefined).toBe(2);
    t.expect(h.fs.hasDir("tmp")).toBe(true);
    t.expect(
      h.fs.ops
        .filter((op) => op.name === "mkdir" && op.path === lockPath("tmp"))
        .map((op) => op.recursive),
    ).toEqual([true]);
  });
});
