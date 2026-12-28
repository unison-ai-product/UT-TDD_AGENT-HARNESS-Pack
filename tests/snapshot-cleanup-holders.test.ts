import { describe, expect, it } from "vitest";
import {
  describeNodeProcesses,
  removeSnapshot,
  rethrowWithHolders,
} from "../scripts/run-vitest-snapshot.ts";

// #2868: snapshot の後片付けが失敗したときの診断。log に生の command line を出さないことを固定する。
describe("snapshot cleanup holder listing", () => {
  // #2868: Windows では directory を cwd に持つ process が残る間 rm が EPERM になる。
  it("waits long enough for a slow-exiting holder before failing the cleanup", () => {
    const options: unknown[] = [];
    removeSnapshot("snapshot", (_path, option) => {
      options.push(option);
    });
    expect(options).toEqual([{ recursive: true, force: true, maxRetries: 10, retryDelay: 200 }]);
  });

  const holderScope = {
    runnerPid: 100,
    runnerStartedAt: Date.parse("2026-01-01T00:00:00.000Z"),
    roots: ["C:\\Temp\\ut-tdd-vitest-100-1"],
    knownPaths: ["src/cli.ts", "tests/sample.test.ts"],
  };
  const row = (pid: number, ppid: number, command: string | null, minute = 1) => ({
    ProcessId: pid,
    ParentProcessId: ppid,
    Name: command === null ? "cmd.exe" : "node.exe",
    Started: `2026-01-01T00:0${minute}:00.0000000Z`,
    Command: command,
  });
  const listing = (rows: unknown[]) => () => ({ status: 0, stdout: JSON.stringify(rows) });

  it("never writes raw arguments or personal paths into the holder listing", () => {
    const secret = "--api-key DUMMY-SECRET-000 --token=DUMMY-TOKEN-000";
    const personal = "C:\\Users\\dummy-user\\private\\notes.txt";
    const lines = describeNodeProcesses(
      holderScope,
      "win32",
      listing([
        row(100, 1, "node scripts/run-vitest-snapshot.ts"),
        row(101, 100, null),
        row(102, 101, `node C:\\Temp\\ut-tdd-vitest-100-1\\src\\cli.ts ${secret} ${personal}`),
        row(103, 100, `node ${personal} ${secret}`),
      ]),
    );
    expect(lines).toEqual([
      "pid=102 ppid=101 started=2026-01-01T00:01:00.0000000Z under-snapshot=true script=src/cli.ts",
      "pid=103 ppid=100 started=2026-01-01T00:01:00.0000000Z under-snapshot=false script=unknown",
      "unrelated-node-processes=0",
    ]);
    expect(lines.join("\n")).not.toMatch(/DUMMY|dummy-user|notes|api-key|token/);
  });

  it("counts unrelated node processes and keeps orphans started during this run", () => {
    const lines = describeNodeProcesses(
      holderScope,
      "win32",
      listing([
        { ...row(1, 0, null), Started: "2025-12-31T00:00:00.0000000Z" },
        row(200, 1, "node unrelated.js"),
        { ...row(201, 999, "node old-orphan.js"), Started: "2025-12-31T00:00:00.0000000Z" },
        row(202, 998, "node -e wait"),
        row(203, 1, "node tests/sample.test.ts C:\\Temp\\ut-tdd-vitest-100-1"),
      ]),
    );
    expect(lines).toEqual([
      "pid=202 ppid=998 started=2026-01-01T00:01:00.0000000Z under-snapshot=false script=unknown",
      "pid=203 ppid=1 started=2026-01-01T00:01:00.0000000Z under-snapshot=true script=tests/sample.test.ts",
      "unrelated-node-processes=2",
    ]);
  });

  it("reports an unavailable listing on failure, timeout or unreadable output", () => {
    const unavailable = ["node process list is unavailable"];
    for (const list of [
      () => ({ status: 1, stdout: "" }),
      () => ({ status: null, stdout: null }),
      () => ({ status: 0, stdout: "not json DUMMY-SECRET-000" }),
      () => {
        throw new Error("ETIMEDOUT");
      },
    ]) {
      expect(describeNodeProcesses(holderScope, "win32", list)).toEqual(unavailable);
    }
    expect(describeNodeProcesses(holderScope, "linux", listing([]))).toEqual([]);
  });

  it("keeps the original EPERM error when the holder listing fails", () => {
    const failure = new Error("EPERM");
    const written: string[] = [];
    let thrown: unknown;
    try {
      rethrowWithHolders(
        failure,
        () => {
          throw new Error("listing timed out");
        },
        (line) => written.push(line),
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(failure);
    expect(written).toEqual([]);
  });
});
