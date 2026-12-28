import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  linuxStartTimeFromStat,
  observeLinuxIdentity,
  observeProcessIdentity,
  observeWindowsIdentity,
  type WindowsSpawn,
  windowsIdentityScript,
} from "../src/runtime/process-identity.ts";
import {
  acquireSnapshotLock,
  classifySnapshotLockClaim,
  decideSnapshotLockStep,
  identityProbeDue,
  interpretSnapshotLockRead,
  parseSnapshotLockWaitMs,
  presenceFromKill,
  resolveSnapshotLockMode,
  type SnapshotLockAcquisition,
  type SnapshotLockRecord,
  snapshotLockDir,
  snapshotStageEnv,
} from "../src/runtime/snapshot-runner-lock.ts";
import { greenOracle } from "./support/red-pair.ts";
import {
  FakeLockFs,
  LOCK_DIR,
  LOCK_TMP_ROOT,
  lockPath,
  rec,
  stubDecide,
  stubInterpretRead,
} from "./support/snapshot-lock-fake.ts";
import { spawnSyncTrace, traceSpawnSync } from "./support/spawn-sync-trace.ts";

// 実 process の観測経路はそのまま使い、spawnSync の結果だけを記録する (query_failed の原因の区別、#2321)。
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { traceSpawnSync: trace } = await import("./support/spawn-sync-trace.ts");
  return { ...actual, spawnSync: trace(actual.spawnSync) };
});

const T1 = "2026-11-16T09:00:00.000Z";
const T2 = "2026-11-16T09:00:05.000Z";
const T3 = "2026-11-16T08:59:00.000Z";
const claim = (startToken = "T1"): SnapshotLockRecord => ({
  schema: 1,
  lockId: "L",
  runner: { pid: 100, startToken },
  repoRoot: "/r",
  queuedAt: T1,
  generation: 1,
  acquiredAt: T1,
});
const waiter = (lockId: string, queuedAt: string, state: "live" | "stale" = "live") => ({
  lockId,
  queuedAt,
  state,
});

describe("snapshot runner lock: fixture preconditions", () => {
  it("exposes the contract-shaped module surface and a working fake io", () => {
    for (const fn of [
      resolveSnapshotLockMode,
      parseSnapshotLockWaitMs,
      presenceFromKill,
      snapshotLockDir,
      interpretSnapshotLockRead,
      classifySnapshotLockClaim,
      decideSnapshotLockStep,
      identityProbeDue,
      snapshotStageEnv,
      acquireSnapshotLock,
    ]) {
      expect(typeof fn).toBe("function");
    }
    const fs = new FakeLockFs();
    fs.seedGen(1, rec("A", { gen: 1 }));
    fs.io.mkdir(lockPath("tmp"));
    fs.io.writeFile(lockPath("tmp/x.json"), "{}");
    fs.io.link(lockPath("tmp/x.json"), lockPath("gen-2.json"));
    expect(() => fs.io.link(lockPath("tmp/x.json"), lockPath("gen-2.json"))).toThrow("EEXIST");
    expect(fs.io.readdir(lockPath("tmp"))).toEqual(["x.json"]);
    expect(stubInterpretRead({ kind: "error", code: "ENOENT" })).toEqual({ kind: "absent" });
    expect(
      stubDecide({
        self: { lockId: "s", queuedAt: T1 },
        current: null,
        waiters: [],
        waitedMs: 0,
        maxWaitMs: 0,
      }),
    ).toEqual({ action: "attempt", generation: 1 });
    expect(LOCK_DIR).toBe(snapshotLockDir(LOCK_TMP_ROOT).replace(/\\/g, "/"));
  });
});

describe("snapshot runner lock: block A pure functions", () => {
  greenOracle("U-SNAPLOCK-001: CI=true skips and other values acquire", (t) => {
    const mode = (CI?: string) =>
      resolveSnapshotLockMode({
        env: CI === undefined ? {} : { CI },
        current: null,
        currentPresence: null,
      });
    t.expect(mode("true")).toBe("skip_ci");
    t.expect(mode("false")).toBe("acquire");
    t.expect(mode("1")).toBe("acquire");
    t.expect(mode("")).toBe("acquire");
    t.expect(mode(undefined)).toBe("acquire");
  });

  greenOracle("U-SNAPLOCK-002: nested needs a matching live unreleased token", (t) => {
    const current = (released = false) => ({ record: rec("L3", { gen: 3 }), released });
    const mode = (
      token: string | undefined,
      presence: true | false | "unknown",
      released = false,
    ) =>
      resolveSnapshotLockMode({
        env: token === undefined ? {} : { UT_TDD_SNAPSHOT_LOCK_TOKEN: token },
        current: current(released),
        currentPresence: presence,
      });
    t.expect(mode("L3", true)).toBe("nested");
    t.expect(mode("L9", true)).toBe("acquire");
    t.expect(mode("L3", false)).toBe("acquire");
    t.expect(mode("L3", true, true)).toBe("acquire");
    t.expect(mode(undefined, true)).toBe("acquire");
    t.expect(mode("L3", "unknown")).toBe("nested");
  });

  greenOracle("U-SNAPLOCK-003: wait ms accepts only unset, empty and decimal digits", (t) => {
    t.expect(parseSnapshotLockWaitMs(undefined)).toEqual({ ok: true, ms: 0 });
    t.expect(parseSnapshotLockWaitMs("")).toEqual({ ok: true, ms: 0 });
    t.expect(parseSnapshotLockWaitMs("0")).toEqual({ ok: true, ms: 0 });
    t.expect(parseSnapshotLockWaitMs("120000")).toEqual({ ok: true, ms: 120000 });
    for (const bad of ["-1", "1.5", " 5", "5s", "9007199254740992"]) {
      t.expect(parseSnapshotLockWaitMs(bad).ok).toBe(false);
    }
  });

  greenOracle("U-SNAPLOCK-004: presence from kill and unknown stays live", (t) => {
    t.expect(presenceFromKill(null)).toBe(true);
    t.expect(presenceFromKill("EPERM")).toBe(true);
    t.expect(presenceFromKill("ESRCH")).toBe(false);
    t.expect(presenceFromKill("EINVAL")).toBe("unknown");
    t.expect(classifySnapshotLockClaim(claim(), "unknown", "not_observed")).toBe("live");
  });

  greenOracle("U-SNAPLOCK-005: absent process is stale (K1)", (t) => {
    const same = { pid: 100, startToken: "T1" };
    t.expect(classifySnapshotLockClaim(claim(), false, "not_observed")).toBe("stale");
    t.expect(classifySnapshotLockClaim(claim(), false, same)).toBe("stale");
  });

  greenOracle(
    "U-SNAPLOCK-006: identity observation decides stale only on a proven mismatch (K2-K4)",
    (t) => {
      const at = (startToken: string | null) => ({ pid: 100, startToken });
      t.expect(classifySnapshotLockClaim(claim("T1"), true, at("T2"))).toBe("stale");
      t.expect(classifySnapshotLockClaim(claim("T1"), true, "query_failed")).toBe("live");
      t.expect(classifySnapshotLockClaim(claim("T1"), true, null)).toBe("stale");
      t.expect(classifySnapshotLockClaim(claim("T1"), true, at("T1"))).toBe("live");
      t.expect(classifySnapshotLockClaim(claim("T1"), true, at(null))).toBe("live");
      t.expect(classifySnapshotLockClaim(claim("T1"), true, "not_observed")).toBe("live");
    },
  );

  greenOracle(
    "U-SNAPLOCK-007: read interpretation separates absent, unavailable and ok (R1-R4)",
    (t) => {
      const text = (o: unknown) =>
        interpretSnapshotLockRead({ kind: "text", text: JSON.stringify(o) });
      const valid = claim();
      t.expect(interpretSnapshotLockRead({ kind: "error", code: "ENOENT" })).toEqual({
        kind: "absent",
      });
      t.expect(interpretSnapshotLockRead({ kind: "error", code: "EACCES" })).toEqual({
        kind: "unavailable",
        reason: "EACCES",
      });
      t.expect(interpretSnapshotLockRead({ kind: "error", code: "EIO" })).toEqual({
        kind: "unavailable",
        reason: "EIO",
      });
      t.expect(interpretSnapshotLockRead({ kind: "error", code: null })).toEqual({
        kind: "unavailable",
        reason: "UNKNOWN",
      });
      t.expect(interpretSnapshotLockRead({ kind: "text", text: "{" })).toEqual({
        kind: "unavailable",
        reason: "malformed",
      });
      const malformed = { kind: "unavailable", reason: "malformed" };
      t.expect(text({ ...valid, runner: { pid: 100, startToken: null } })).toEqual(malformed);
      t.expect(text({ ...valid, runner: { pid: 100, startToken: "" } })).toEqual(malformed);
      t.expect(text({ ...valid, runner: { pid: 0, startToken: "T1" } })).toEqual(malformed);
      t.expect(text({ ...valid, lockId: undefined })).toEqual(malformed);
      t.expect(text({ ...valid, schema: 2 })).toEqual(malformed);
      t.expect(text(valid)).toEqual({ kind: "ok", record: valid });
    },
  );

  greenOracle("U-SNAPLOCK-008: only the earliest live waiter may attempt", (t) => {
    const step = (
      current: "free" | "stale" | null,
      w: { lockId: string; queuedAt: string },
      self: { lockId: string; queuedAt: string },
    ) =>
      decideSnapshotLockStep({
        self,
        current: current === null ? null : { generation: 3, state: current },
        waiters: [{ ...w, state: "live" }],
        waitedMs: 0,
        maxWaitMs: 600000,
      }).action;
    t.expect(step(null, { lockId: "a", queuedAt: T1 }, { lockId: "s", queuedAt: T2 })).toBe("wait");
    t.expect(step("stale", { lockId: "a", queuedAt: T1 }, { lockId: "s", queuedAt: T2 })).toBe(
      "wait",
    );
    t.expect(step("free", { lockId: "a", queuedAt: T1 }, { lockId: "b", queuedAt: T1 })).toBe(
      "wait",
    );
    t.expect(step("free", { lockId: "b", queuedAt: T1 }, { lockId: "a", queuedAt: T1 })).toBe(
      "attempt",
    );
    t.expect(step("free", { lockId: "a", queuedAt: T2 }, { lockId: "z", queuedAt: T1 })).toBe(
      "attempt",
    );
  });

  greenOracle(
    "U-SNAPLOCK-009: stale waiters do not count and the next generation is current + 1",
    (t) => {
      const base = { self: { lockId: "s", queuedAt: T1 }, waitedMs: 0, maxWaitMs: 600000 };
      const stale = [waiter("S", T3, "stale")];
      t.expect(decideSnapshotLockStep({ ...base, current: null, waiters: stale }).action).toBe(
        "attempt",
      );
      t.expect(decideSnapshotLockStep({ ...base, current: null, waiters: [] })).toEqual({
        action: "attempt",
        generation: 1,
      });
      t.expect(
        decideSnapshotLockStep({ ...base, current: { generation: 7, state: "free" }, waiters: [] }),
      ).toEqual({
        action: "attempt",
        generation: 8,
      });
      t.expect(
        decideSnapshotLockStep({
          ...base,
          current: { generation: 7, state: "stale" },
          waiters: [],
        }),
      ).toEqual({
        action: "attempt",
        generation: 8,
      });
    },
  );

  greenOracle(
    "U-SNAPLOCK-010: give up only when the wait limit is reached and nothing is attemptable",
    (t) => {
      const step = (state: "free" | "live", waitedMs: number, maxWaitMs: number) =>
        decideSnapshotLockStep({
          self: { lockId: "s", queuedAt: T1 },
          current: { generation: 2, state },
          waiters: [],
          waitedMs,
          maxWaitMs,
        }).action;
      t.expect(step("live", 59999, 60000)).toBe("wait");
      t.expect(step("live", 60000, 60000)).toBe("give_up");
      t.expect(step("live", 0, 0)).toBe("give_up");
      t.expect(step("free", 70000, 60000)).toBe("attempt");
    },
  );

  greenOracle("U-SNAPLOCK-011: identity probe is due on first sight and after 300000 ms", (t) => {
    t.expect(identityProbeDue(null, 0)).toBe(true);
    t.expect(identityProbeDue(1000, 300999)).toBe(false);
    t.expect(identityProbeDue(1000, 301000)).toBe(true);
    t.expect(identityProbeDue(1000, 1000)).toBe(false);
  });

  greenOracle("U-SNAPLOCK-012: only an acquired runner adds the token to the stage env", (t) => {
    const acquired: SnapshotLockAcquisition = {
      kind: "acquired",
      lockId: "L5",
      generation: 5,
      release: () => undefined,
    };
    for (const base of [{ PATH: "p" }, { PATH: "p", UT_TDD_SNAPSHOT_LOCK_TOKEN: "old" }]) {
      t.expect(snapshotStageEnv(base, acquired)).toEqual({
        PATH: "p",
        UT_TDD_SNAPSHOT_LOCK_TOKEN: "L5",
      });
      t.expect(snapshotStageEnv(base, { kind: "nested", generation: 2 })).toEqual(base);
      t.expect(snapshotStageEnv(base, { kind: "skipped_ci" })).toEqual(base);
    }
  });

  greenOracle(
    "U-SNAPLOCK-013: lock dir is derived from tmpRoot and avoids the vitest root names",
    (t) => {
      for (const tmpRoot of ["/t", "C:\\t"]) {
        const dir = snapshotLockDir(tmpRoot);
        t.expect(dir).toBe(join(tmpRoot, "ut-tdd-snapshot-runner-lock"));
        const name = dir.split(/[\\/]/).pop() ?? "";
        t.expect(name.startsWith("ut-tdd-vitest-")).toBe(false);
        t.expect(/^ut-tdd-vitest-(head-|cache-)?\d+-\d+/.test(name)).toBe(false);
      }
    },
  );
});

describe("snapshot runner lock: process identity port (design §14 step 4)", () => {
  it("uses an absolute PowerShell path and classifies only GetProcessById ArgumentException as absent", () => {
    let executable = "";
    let args: string[] = [];
    let options: Parameters<WindowsSpawn>[2] | undefined;
    const respond =
      (stdout: string, status = 0, error: Error | null = null): WindowsSpawn =>
      (file, argv, opts) => {
        executable = file;
        args = argv;
        options = opts;
        return { error, status, stdout };
      };
    const token = "2026-12-07T01:02:03.1234560Z";
    expect(observeWindowsIdentity(42, "C:\\Windows", respond(`TOKEN:${token}\n`))).toEqual({
      pid: 42,
      startToken: `win32:${token}`,
    });
    expect(executable).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-Command"]);
    expect(options).toEqual({ encoding: "utf8", timeout: 15_000, windowsHide: true });
    expect(args[3]).toContain("GetProcessById(42)");
    expect(args[3]).toContain("$utc.Ticks % [long]10");
    expect(args[3]).toContain("$ErrorActionPreference = 'Stop'");
    expect(args[3]).toContain("catch [ArgumentException]");
    expect(args[3]).toContain("catch {");
    const script = windowsIdentityScript(42);
    expect(script.indexOf("exit 0")).toBeLessThan(script.indexOf("$p.StartTime"));
    expect(script.slice(script.indexOf("$p.StartTime"))).not.toContain("catch [ArgumentException]");
    expect(observeWindowsIdentity(42, "C:\\Windows", respond("NONE\n"))).toBeNull();
    expect(observeWindowsIdentity(42, "C:\\Windows", respond("FAIL\n", 1))).toBe("query_failed");
    expect(
      observeWindowsIdentity(42, "C:\\Windows", respond("TOKEN:2026-12-07T01:02:03.1234561Z\n")),
    ).toBe("query_failed");
    expect(observeWindowsIdentity(42, "C:\\Windows", respond("access denied\n"))).toBe(
      "query_failed",
    );
    expect(
      observeWindowsIdentity(
        42,
        "C:\\Windows",
        respond(`TOKEN:${token}\n`, 0, new Error("timeout")),
      ),
    ).toBe("query_failed");
    expect(observeWindowsIdentity(42, "", respond(`TOKEN:${token}\n`))).toBe("query_failed");
    expect(script).not.toContain("Get-CimInstance");
  });

  it("spawnSync trace separates timeout, nonzero exit and launch failure without changing results", () => {
    const failure = (code: string) => Object.assign(new Error(code), { code });
    const base = { pid: 1, output: [], stderr: "", signal: null };
    const results = [
      { ...base, status: null, signal: "SIGTERM", stdout: "", error: failure("ETIMEDOUT") },
      { ...base, status: 1, stdout: "FAIL\n" },
      { ...base, status: null, stdout: null, error: failure("ENOENT") },
    ];
    const options = { timeout: 15_000 };
    const before = spawnSyncTrace.length;
    for (const result of results) {
      const spawn = vi.fn((..._args: unknown[]) => result);
      expect(traceSpawnSync(spawn)("C:\\x\\powershell.exe", ["-Command"], options)).toBe(result);
      expect(spawn).toHaveBeenCalledWith("C:\\x\\powershell.exe", ["-Command"], options);
    }
    const lines = spawnSyncTrace.slice(before);
    expect(lines.map((line) => line.replace(/ elapsed=\d+ms/, ""))).toEqual([
      "powershell.exe status=null signal=SIGTERM code=ETIMEDOUT stdout=empty limit=15000ms",
      "powershell.exe status=1 signal=null code=none stdout=FAIL limit=15000ms",
      "powershell.exe status=null signal=null code=ENOENT stdout=empty limit=15000ms",
    ]);
    expect(lines.every((line) => / elapsed=\d+ms /.test(line))).toBe(true);
  });

  it.skipIf(process.platform !== "win32")(
    "matches the CIM UTC token for a live PID repeatedly with PATH empty",
    async () => {
      const previousPath = process.env.PATH;
      const traceStart = spawnSyncTrace.length;
      const observed = () => spawnSyncTrace.slice(traceStart).join(" | ");
      try {
        process.env.PATH = "";
        const initial = observeProcessIdentity(process.pid, "win32");
        let first = initial;
        if (initial === "query_failed") {
          console.info(
            "live PID identity first observation was query_failed; retrying once after a short wait",
          );
          await new Promise((resolve) => setTimeout(resolve, 250));
          first = observeProcessIdentity(process.pid, "win32");
          const retryResult =
            first === "query_failed" ? "query_failed" : first === null ? "null" : "identity";
          console.info(`live PID identity retry result: ${retryResult} [${observed()}]`);
        }
        const second = observeProcessIdentity(process.pid, "win32");
        expect(observed()).toContain("powershell.exe status=");
        expect(first, observed()).not.toBeNull();
        expect(first, observed()).not.toBe("query_failed");
        expect(second, observed()).toEqual(first);
        if (typeof first !== "object" || first === null)
          throw new Error("missing process identity");

        const systemRoot = process.env.SystemRoot;
        if (!systemRoot) throw new Error("SystemRoot is not set");
        let injectedStartTimeFailure = false;
        let cimToken: string | undefined;
        let injectedStatus: number | null | undefined;
        let injectedDetail = "";
        const injectedObserver = observeWindowsIdentity(
          process.pid,
          systemRoot,
          (executable, args, options) => {
            const injectedArgs = [...args];
            const script = injectedArgs[3];
            if (!script?.includes("$utc = $p.StartTime.ToUniversalTime()"))
              throw new Error("StartTime injection point is missing");
            injectedArgs[3] = script.replace(
              "$utc = $p.StartTime.ToUniversalTime()",
              "throw [ArgumentException]::new('injected StartTime')",
            );
            const cimQuery =
              `$cim = Get-CimInstance Win32_Process -Filter 'ProcessId=${process.pid}' -ErrorAction Stop; ` +
              "Write-Output ('CIM:' + $cim.CreationDate.ToUniversalTime().ToString(" +
              "'o', [Globalization.CultureInfo]::InvariantCulture)); ";
            injectedArgs[3] = cimQuery + injectedArgs[3];
            injectedStartTimeFailure = true;
            // 本番 timeout (15s) は CIM 照会を前置すると Windows CI で超過し得る (#2787)。
            // 検証用の注入 spawn だけ時間予算を広げる。本番値は変えない。
            const result = spawnSync(executable, injectedArgs, { ...options, timeout: 40_000 });
            injectedStatus = result.status;
            injectedDetail = `status=${String(result.status)} signal=${String(result.signal)} error=${result.error?.message ?? "none"}`;
            const output = String(result.stdout ?? "");
            const lines = output.split(/\r?\n/);
            const cimLines = lines.filter((line) => line.startsWith("CIM:"));
            if (cimLines.length === 1) cimToken = cimLines[0]?.slice("CIM:".length);
            const remainingOutput = output.replace(/^CIM:[^\r\n]*(?:\r?\n|$)/m, "");
            return { error: result.error ?? null, status: result.status, stdout: remainingOutput };
          },
        );
        expect(injectedStartTimeFailure).toBe(true);
        expect(injectedStatus, injectedDetail).toBe(1);
        expect(injectedObserver).toBe("query_failed");
        expect(classifySnapshotLockClaim(claim("T1"), true, injectedObserver)).toBe("live");
        expect(cimToken).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
        expect(first.startToken).toBe(`win32:${cimToken}`);
      } finally {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
      }
    },
    90_000,
  );

  it("parses starttime after the last ')' even when comm contains spaces and parentheses", () => {
    const fields = Array.from({ length: 20 }, (_, i) => String(i + 3));
    fields[19] = "987654";
    expect(linuxStartTimeFromStat(`42 (node (x) y) ${fields.join(" ")}`)).toBe("987654");
    expect(linuxStartTimeFromStat("42 node S 1")).toBeNull();
  });

  it("fails the Linux observation instead of dropping an unreadable or empty boot_id", () => {
    const stat = `42 (node) S ${Array.from({ length: 18 }, (_, i) => String(i + 4)).join(" ")} 999`;
    const reader =
      (boot: string | Error) =>
      (path: string): string => {
        if (path === "/proc/42/stat") return stat;
        if (boot instanceof Error) throw boot;
        return boot;
      };
    const ok = observeLinuxIdentity(42, reader("b-1\n"));
    expect(ok).toEqual({ pid: 42, startToken: "linux:b-1:999" });
    // 成功 → 失敗: 同じ process の token が変わらず、観測の失敗 (K4 で live) になる。
    expect(
      observeLinuxIdentity(42, reader(Object.assign(new Error("EACCES"), { code: "EACCES" }))),
    ).toBe("query_failed");
    expect(observeLinuxIdentity(42, reader("  \n"))).toBe("query_failed");
    // 失敗 → 成功: 読めたときは元と同じ token に戻る。
    expect(observeLinuxIdentity(42, reader("b-1"))).toEqual(ok);
    const missing = (path: string): string => {
      throw Object.assign(new Error(path), { code: "ENOENT" });
    };
    expect(observeLinuxIdentity(42, missing)).toBeNull();
  });

  it("returns the same non-empty startToken for this process on repeated observation", () => {
    const first = observeProcessIdentity(process.pid);
    const second = observeProcessIdentity(process.pid);
    // 生きている自分を「process が無い」(null) と答えてはならない (K2 の誤判定になる)。
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    // Linux は /proc を読むだけなので観測の失敗を許さない。Windows / macOS は外部の command の起動が
    // 負荷で上限を超えると "query_failed" になりうる (K4 で live、安全側)。観測できたときは同じ値である。
    if (process.platform === "linux") expect(first).not.toBe("query_failed");
    if (
      typeof first === "object" &&
      first !== null &&
      typeof second === "object" &&
      second !== null
    ) {
      expect(typeof first.startToken).toBe("string");
      expect(second).toEqual(first);
    }
  }, 60_000);
});
