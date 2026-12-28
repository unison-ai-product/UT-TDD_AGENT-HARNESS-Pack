/**
 * issue #2752: 時間切れの root の子孫の回収 (CANDIDATE-U-HFACC-013、016 の「子 process が残らない」)。
 * 契約: dev/docs/design/harness/L6-function-design/human-free-acceptance.md §6 (時間切れは process tree ごと終了)。
 *
 * taskkill は tree を列挙してから終了させる。負荷時は、列挙の後に (まだ生きていた) wrapper が孫を起動し、
 * 孫が孤児として残る (#2752 の再現)。この競合の発生そのものは負荷に依存するので、ここでは
 * (1) 子孫の判定を合成の一覧で決定的に検査し、(2) 競合が残す状態 (終了済みの親と、その親を
 * ParentProcessId に持つ生きた孤児) を Windows で作って回収を検査し、(3) 列挙の失敗が fail-close になることを見る。
 * (4) 一覧の行の解析は、実際の CIM の一覧の形 (System Idle Process の `0,0,<起動時刻>` を含む) で検査し、
 * Windows では実機の CIM の一覧を取る。(5) runner の elapsedMs は回収の完了までを含む (#2753 r2)。
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createListingDeadline,
  newDescendants,
  type ProcessLister,
  type ProcessRow,
  parseProcessRow,
  reapProcessTree,
  runHookUnderHostTimeout,
  startProcessLister,
} from "../src/acceptance/hook-host-runner.ts";
import {
  type HookFixture,
  isAlive,
  makeHookFixture,
  recordedChildPid,
} from "./support/human-free-acceptance-fixtures.ts";

const CASE_MS = 60000;
const SINCE = 1_000_000;
const ROOT = 100;
const RUNNER = 50;
// 起動されると、detached の孫を 1 つ起動してその pid を argv[2] に書き、自分は待ち続ける。
const PARENT = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true });
child.unref();
writeFileSync(process.argv[2], String(child.pid));
setInterval(() => {}, 1000);
`;

const row = (pid: number, ppid: number, createdMs = SINCE + pid): ProcessRow => ({
  pid,
  ppid,
  createdMs,
});

const dirs: string[] = [];
const pids: number[] = [];
const fixtures: HookFixture[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid);
    } catch {
      // 既に終了している。
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function startParent(): Promise<{ parent: ChildProcess; grandchild: number }> {
  const dir = mkdtempSync(join(tmpdir(), "hfacc-reap-"));
  dirs.push(dir);
  writeFileSync(join(dir, "parent.mjs"), PARENT);
  const pidFile = join(dir, "grandchild.pid");
  // 孫は親の cwd を引き継ぐ。取り残しても snapshot を掴まない場所で起動する (#2868)。
  const parent = spawn(process.execPath, [join(dir, "parent.mjs"), pidFile], {
    cwd: tmpdir(),
    stdio: "ignore",
  });
  pids.push(parent.pid as number);
  for (let i = 0; i < 1500 && !existsSync(pidFile); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const grandchild = Number(readFileSync(pidFile, "utf8").trim());
  pids.push(grandchild);
  return { parent, grandchild };
}

describe("Issue #2752: 子孫の判定 (合成の一覧)", () => {
  it("root から ParentProcessId でたどれる子と孫を、一覧の順に依らず返す", () => {
    const rows = [row(300, 200), row(200, ROOT), row(ROOT, RUNNER)];
    expect(newDescendants(rows, new Set([ROOT]), SINCE).sort()).toEqual([200, 300]);
  });

  it("root の親と兄弟は含めない", () => {
    const rows = [row(RUNNER, 1, SINCE - 5000), row(ROOT, RUNNER), row(101, RUNNER), row(102, 101)];
    expect(newDescendants(rows, new Set([ROOT]), SINCE)).toEqual([]);
  });

  it("hook の起動より前に作られた process (pid の再利用) とその子は含めない", () => {
    const rows = [row(200, ROOT, SINCE - 1), row(201, 200), row(202, ROOT)];
    expect(newDescendants(rows, new Set([ROOT]), SINCE)).toEqual([202]);
  });

  it("回収済みの pid は返さず、その子だけを返す", () => {
    const rows = [row(200, ROOT), row(300, 200)];
    expect(newDescendants(rows, new Set([ROOT, 200]), SINCE)).toEqual([300]);
  });
});

describe("Issue #2752: 一覧の行の解析 (実際の CIM の一覧の形)", () => {
  it("System Idle Process の `0,0,<起動時刻>` を含む CIM の一覧を、すべて正当な行として読む", () => {
    // Get-CimInstance Win32_Process の先頭の形 (Idle、System、Registry、smss) と、CRLF の行末。
    const listing = [
      "0,0,1797209942426",
      "4,0,1797209942426",
      "180,4,1797209939000",
      "612,4,1797209945123\r",
    ];
    expect(listing.map(parseProcessRow)).toEqual([
      { pid: 0, ppid: 0, createdMs: 1797209942426 },
      { pid: 4, ppid: 0, createdMs: 1797209942426 },
      { pid: 180, ppid: 4, createdMs: 1797209939000 },
      { pid: 612, ppid: 4, createdMs: 1797209945123 },
    ]);
  });

  it("形式に合わない行は読まない", () => {
    for (const line of ["", "END", "1,2", "1,2,3,4", "a,2,3", "-1,2,3", "1,,3", "1.5,2,3"]) {
      expect(parseProcessRow(line)).toBeUndefined();
    }
  });
});

describe("Issue #3066: 準備と一覧の上限を別々に数える (偽の timer)", () => {
  const withDeadline = (
    check: (d: ReturnType<typeof createListingDeadline>, e: string[]) => void,
  ) => {
    vi.useFakeTimers();
    try {
      const errors: string[] = [];
      const deadline = createListingDeadline({ prepareMs: 100, listMs: 100 }, (error) =>
        errors.push(error.message),
      );
      check(deadline, errors);
    } finally {
      vi.useRealTimers();
    }
  };

  it("準備と一覧がそれぞれ上限内なら、合計が上限を超えても時間切れにしない", () => {
    withDeadline((deadline, errors) => {
      deadline.start();
      vi.advanceTimersByTime(70);
      expect(deadline.readPreparation("STARTED")).toBe(true);
      expect(deadline.readPreparation("READY")).toBe(true);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(70);
      expect(errors).toEqual([]);
      expect(deadline.readPreparation("1,2,3")).toBe(false);
      deadline.stop();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(1000);
      expect(errors).toEqual([]);
    });
  });

  it("準備の後の一覧は、READY から一覧の上限で時間切れになる", () => {
    withDeadline((deadline, errors) => {
      deadline.start();
      vi.advanceTimersByTime(70);
      deadline.readPreparation("READY");
      vi.advanceTimersByTime(99);
      expect(errors).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(errors).toEqual([
        "process listing timed out (phase: listing, limit 100ms, 170ms since start)",
      ]);
    });
  });

  it("STARTED では数え直さず、準備の上限で時間切れになる", () => {
    withDeadline((deadline, errors) => {
      deadline.start();
      vi.advanceTimersByTime(70);
      deadline.readPreparation("STARTED");
      vi.advanceTimersByTime(30);
      expect(errors).toEqual([
        "process listing timed out (phase: first CIM query, limit 100ms, 100ms since start)",
      ]);
    });
  });
});

describe("Issue #2752: 列挙の失敗は fail-close", () => {
  it("一覧を取る shell が無い (ENOENT) と、一覧も回収も reject する", async () => {
    const lister = startProcessLister("ut-tdd-no-such-shell-2752");
    try {
      await expect(lister.list()).rejects.toMatchObject({ code: "ENOENT" });
      await expect(reapProcessTree(2 ** 30, Date.now(), lister)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      lister.close();
    }
  });

  it("一覧を取る process が非 0 で終了すると (CIM のエラーと同じ)、一覧も回収も reject する", async () => {
    // node は PowerShell の引数 (-NoProfile) を解釈できず、非 0 で終了する。
    const lister = startProcessLister(process.execPath);
    try {
      await expect(lister.list()).rejects.toThrow(/process lister exited/);
      await expect(reapProcessTree(2 ** 30, Date.now(), lister)).rejects.toThrow(
        /process lister exited/,
      );
    } finally {
      lister.close();
    }
  });
});

if (process.platform === "win32") {
  describe("Issue #2752: 実機の CIM の一覧", () => {
    it(
      "list() は実際の一覧 (PID 0 の行を含む) で成功し、自分の process を含む",
      async () => {
        const lister = startProcessLister();
        try {
          const rows = await lister.list();
          expect(rows.some((r) => r.pid === process.pid)).toBe(true);
          expect(rows.some((r) => r.pid === 0)).toBe(false);
        } finally {
          lister.close();
        }
      },
      CASE_MS,
    );
  });

  describe("Issue #3066: 準備の待ちと一覧の取得を別々の上限で閉じる", () => {
    it.each([
      {
        name: "準備が上限を超える",
        limits: { prepareMs: 1, listMs: CASE_MS },
        phase: /timed out \(phase: (shell start|first CIM query), limit 1ms/,
      },
      {
        name: "準備の後の一覧が上限を超える",
        limits: { prepareMs: CASE_MS, listMs: 1 },
        phase: /timed out \(phase: listing, limit 1ms/,
      },
    ])(
      "$name と、段階を示して一覧も回収も reject する",
      async ({ limits, phase }) => {
        const lister = startProcessLister(undefined, limits);
        try {
          await expect(lister.list()).rejects.toThrow(phase);
          await expect(reapProcessTree(2 ** 30, Date.now(), lister)).rejects.toThrow(phase);
        } finally {
          lister.close();
        }
      },
      CASE_MS,
    );
  });

  describe("Issue #2752: runner は回収を確かめてから返す", () => {
    const LIST_DELAY_MS = 2000;
    const runFixture = (
      fixture: HookFixture,
      startLister: () => ProcessLister,
      cwd = fixture.root,
    ) =>
      runHookUnderHostTimeout(
        {
          settingsPath: fixture.settingsPath,
          event: "PreToolUse",
          matcher: "Agent|Task",
          cwd,
        },
        { startLister },
      );

    it(
      "elapsedMs は子孫の回収の完了までを含む (列挙が遅いと、その遅れが elapsedMs に出る)",
      async () => {
        const fixture = makeHookFixture({ timeout: 2, onFailure: "block" });
        fixtures.push(fixture);
        const slow = (): ProcessLister => {
          const real = startProcessLister();
          return {
            list: async () => {
              await new Promise((resolve) => setTimeout(resolve, LIST_DELAY_MS));
              return real.list();
            },
            close: () => real.close(),
          };
        };
        const before = Date.now();
        const result = await runFixture(fixture, slow);
        const wall = Date.now() - before;
        expect(result.timedOut).toBe(true);
        expect(result.elapsedMs).toBeGreaterThanOrEqual(2000 + LIST_DELAY_MS);
        expect(wall - result.elapsedMs).toBeLessThan(1000);
        const pid = recordedChildPid(fixture.pidFile);
        expect(pid).toBeGreaterThan(0);
        expect(isAlive(pid as number)).toBe(false);
      },
      CASE_MS,
    );

    it(
      "回収を確かめられない (一覧の取得元が起動できない) と、runner は判定を返さず reject する",
      async () => {
        const fixture = makeHookFixture({ timeout: 2, onFailure: "block" });
        fixtures.push(fixture);
        // 回収されない wrapper の cwd が fixture の dir に残ると後始末が EPERM になるので、cwd は外に置く。
        await expect(
          runFixture(fixture, () => startProcessLister("ut-tdd-no-such-shell-2752"), tmpdir()),
        ).rejects.toMatchObject({ code: "ENOENT" });
        // 回収されなかった wrapper (記録された孫の親) と孫を、この試験の側で終了させる。
        for (let i = 0; i < 500 && recordedChildPid(fixture.pidFile) === undefined; i++) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        const grandchild = recordedChildPid(fixture.pidFile);
        if (grandchild !== undefined) {
          const lister = startProcessLister();
          try {
            const wrapper = (await lister.list()).find((r) => r.pid === grandchild)?.ppid;
            if (wrapper !== undefined && wrapper !== 0) pids.push(wrapper);
          } finally {
            lister.close();
          }
        }
      },
      CASE_MS,
    );
  });

  describe("Issue #2752: Windows で孤児を回収する", () => {
    it(
      "終了済みの親を持つ孤児を回収し、親が対象でない process は終了させない",
      async () => {
        const started = Date.now();
        const target = await startParent();
        const bystander = await startParent();
        const lister = startProcessLister();
        try {
          // 親だけを終了させる。taskkill の列挙に入らなかった孫と同じく、孤児が残る (対照)。
          target.parent.kill();
          await new Promise((resolve) => target.parent.once("exit", resolve));
          expect(isAlive(target.grandchild)).toBe(true);
          await reapProcessTree(target.parent.pid as number, started, lister);
          expect(isAlive(target.grandchild)).toBe(false);
          expect(isAlive(bystander.parent.pid as number)).toBe(true);
          expect(isAlive(bystander.grandchild)).toBe(true);
        } finally {
          lister.close();
        }
      },
      CASE_MS,
    );
  });
}
