/**
 * snapshot runner の同時実行の排他 (issue #1665) の runner の入口 (block C) の oracle。
 * 契約: dev/docs/design/harness/L6-function-design/snapshot-runner-lock.md §8・§9・§11・§14、
 * oracle: dev/docs/test-design/harness/L7-unit/L7-snapshot-runner-lock-test-design.md §3.3。
 */
import { describe, expect, it } from "vitest";
import type {
  SnapshotLockAcquisition,
  SnapshotLockRecord,
} from "../src/runtime/snapshot-runner-lock.ts";

interface RedContextAsync {
  expect: typeof expect;
  mode: "red" | "pair";
}

// Green の後の oracle (テスト設計 §1 の 3)。本体を本物の expect で走らせる。
function greenOracleAsync(name: string, body: (t: RedContextAsync) => Promise<void>): void {
  it(name, async () => {
    expect.hasAssertions();
    let completed = false;
    await body({ expect, mode: "red" });
    completed = true;
    expect(completed).toBe(true);
  });
}

type MainDeps = {
  acquire: (options: unknown) => SnapshotLockAcquisition;
  release: (acquisition: SnapshotLockAcquisition) => void;
  run: (args: readonly string[], repoRoot: string, env: NodeJS.ProcessEnv) => void;
  parseWaitMs: (
    raw: string | undefined,
  ) => { ok: true; ms: number } | { ok: false; message: string };
  stageEnv: (env: NodeJS.ProcessEnv, acquisition: SnapshotLockAcquisition) => NodeJS.ProcessEnv;
  getuid?: () => number;
  write: (line: string) => void;
};
type Main = (argv: readonly string[], env: NodeJS.ProcessEnv, deps: MainDeps) => number;

// Red では実物の属性を取り、対の通常 it では実装に依らない代用 (何もしない関数) を使う。
async function loadMain(t: RedContextAsync): Promise<Main> {
  const mod = (await import("../scripts/run-vitest-snapshot.ts")) as Record<string, unknown>;
  const main = mod.runSnapshotRunnerMain;
  t.expect(typeof main).toBe("function");
  if (t.mode === "pair" || typeof main !== "function") return () => 0;
  return main as Main;
}

const holder: SnapshotLockRecord = {
  schema: 1,
  lockId: "H",
  runner: { pid: 4242, startToken: "T-H" },
  repoRoot: "/other/repo",
  queuedAt: "2026-12-02T00:00:00.000Z",
  generation: 3,
  acquiredAt: "2026-12-02T00:00:00.000Z",
};

function harness(o: {
  acquisition?: SnapshotLockAcquisition;
  run?: () => void;
  parseWaitMs?: MainDeps["parseWaitMs"];
  getuid?: () => number;
}) {
  const calls: string[] = [];
  const lines: string[] = [];
  const runArgs: unknown[][] = [];
  const marker: NodeJS.ProcessEnv = { UT_TDD_TEST_STAGE_ENV_MARKER: "1" };
  const acquisition: SnapshotLockAcquisition = o.acquisition ?? {
    kind: "acquired",
    lockId: "L1",
    generation: 1,
    release: () => undefined,
  };
  const deps: MainDeps = {
    acquire: () => {
      calls.push("acquire");
      return acquisition;
    },
    release: () => {
      calls.push("release");
    },
    run: (...args) => {
      calls.push("run");
      runArgs.push(args);
      o.run?.();
    },
    parseWaitMs:
      o.parseWaitMs ??
      (() => {
        calls.push("parseWaitMs");
        return { ok: true, ms: 0 };
      }),
    stageEnv: () => {
      calls.push("stageEnv");
      return marker;
    },
    getuid: o.getuid ?? (() => 1000),
    write: (line) => {
      lines.push(line.trim());
    },
  };
  return { calls, lines, runArgs, marker, deps };
}

const afterAcquire = (calls: string[]): string[] => calls.slice(calls.indexOf("acquire") + 1);

describe("snapshot runner lock: block C entrypoint", () => {
  greenOracleAsync(
    "U-SNAPLOCK-026: argument, root and wait-value checks finish before acquiring",
    async (t) => {
      const main = await loadMain(t);
      const cases: { argv: string[]; getuid?: () => number; badWait?: boolean }[] = [
        { argv: ["--help"] },
        { argv: ["--not-an-option"] },
        { argv: ["--watch"] },
        { argv: ["dev/tests/setup.test.ts"], getuid: () => 0 },
        { argv: ["dev/tests/setup.test.ts"], badWait: true },
      ];
      for (const c of cases) {
        const h = harness({
          getuid: c.getuid,
          parseWaitMs: c.badWait ? () => ({ ok: false, message: "bad wait" }) : undefined,
        });
        try {
          main(c.argv, {}, h.deps);
        } catch {
          // 判定の失敗は例外でも終了コードでもよい。観測するのは acquire の呼び出しの有無だけである。
        }
        t.expect(h.calls.filter((name) => name === "acquire")).toHaveLength(0);
      }
    },
  );

  greenOracleAsync(
    "U-SNAPLOCK-027: acquire, stage env, run and release run in order and release survives a failing run",
    async (t) => {
      const main = await loadMain(t);
      const ok = harness({});
      main(["dev/tests/setup.test.ts"], {}, ok.deps);
      t.expect(ok.calls.filter((c) => c !== "parseWaitMs")).toEqual([
        "acquire",
        "stageEnv",
        "run",
        "release",
      ]);
      t.expect(ok.runArgs[0]?.[2]).toBe(ok.marker);

      const failing = harness({
        run: () => {
          throw new Error("run failed for U-SNAPLOCK-027");
        },
      });
      let thrown: unknown;
      try {
        main(["dev/tests/setup.test.ts"], {}, failing.deps);
      } catch (error) {
        thrown = error;
      }
      t.expect(thrown instanceof Error ? thrown.message : thrown).toBe(
        "run failed for U-SNAPLOCK-027",
      );
      const order = failing.calls.filter((c) => c === "run" || c === "release");
      t.expect(order).toEqual(["run", "release"]);
    },
  );

  greenOracleAsync(
    "U-SNAPLOCK-028: busy exits 2 and unavailable exits 3 without running or releasing",
    async (t) => {
      const main = await loadMain(t);
      const busy = harness({
        acquisition: { kind: "busy", holder, waitedMs: 0, lockDir: "D" },
      });
      const busyCode = main(["dev/tests/setup.test.ts"], {}, busy.deps);
      t.expect(busyCode).toBe(2);
      t.expect(afterAcquire(busy.calls).filter((c) => c === "run" || c === "release")).toEqual([]);
      t.expect(busy.lines.some((l) => /(?:^|\s)holder_pid=4242(?:\s|$)/.test(l))).toBe(true);
      t.expect(busy.lines.some((l) => /(?:^|\s)lock=D(?:\s|$)/.test(l))).toBe(true);

      const unavailable = harness({
        acquisition: { kind: "unavailable", reason: "EPERM", lockDir: "D" },
      });
      const unavailableCode = main(["dev/tests/setup.test.ts"], {}, unavailable.deps);
      t.expect(unavailableCode).toBe(3);
      t.expect(
        afterAcquire(unavailable.calls).filter((c) => c === "run" || c === "release"),
      ).toEqual([]);
      t.expect(unavailable.lines.some((l) => /(?:^|\s)reason=EPERM(?:\s|$)/.test(l))).toBe(true);
      t.expect(unavailable.lines.some((l) => /(?:^|\s)lock=D(?:\s|$)/.test(l))).toBe(true);
    },
  );
});
