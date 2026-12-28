/**
 * 残ったプロセスの回収 (reap、issue #1459) の oracle (片付け・記録・port・CLI)。
 * 契約: dev/docs/design/harness/L6-function-design/process-reap.md、
 * 対の oracle は dev/docs/test-design/harness/L7-unit/L7-process-reap-test-design.md (§3)。
 *
 * 実装: src/runtime/process-reap.ts ほか (L6 §11 の 2)。
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type ApplyDeps,
  afterKill,
  applyInput,
  baseProcs,
  entry,
  FILE,
  fakeDeps,
  HOSTS,
  loadApply,
  loadCli,
  loadPort,
  loadRegistry,
  okRead,
  orphanTable,
  type Proc,
  proc,
  REPO,
  type RegistryIo,
  type RegistryRead,
  type RegistryReadIo,
  type Table,
  type TerminateResult,
  withoutOwner,
} from "./support/process-reap-fixture.ts";
import { removeTestTree } from "./support/temp-tree.ts";

describe("process reap — 片付け (fake port)", () => {
  it("U-REAP-020 POSIX では停止しない", async () => {
    const { applyReap } = await loadApply();
    const { deps, log } = fakeDeps([orphanTable], [okRead()]);
    const result = applyReap(applyInput("linux"), deps);
    expect(log.calls.filter((c) => c.startsWith("terminate:"))).toEqual([]);
    expect(log.removed).toEqual([]);
    expect(result.kind).toBe("done");
    if (result.kind === "done") {
      expect(result.applied[0]?.outcome).toBe("skipped");
      expect(result.applied[0]?.reason).toBe("platform_unproven");
    }
  });

  it("U-REAP-021 意図を監査に書けなければ止めない。書けるときは停止より前に書く", async () => {
    const { applyReap } = await loadApply();
    const failing = fakeDeps([orphanTable, afterKill], [okRead()], {
      appendAudit: (line) => line.phase !== "intent",
    });
    applyReap(applyInput(), failing.deps);
    expect(failing.log.calls.filter((c) => c.startsWith("terminate:"))).toEqual([]);
    expect(failing.log.removed).toEqual([]);
    const ok = fakeDeps([orphanTable, afterKill], [okRead()]);
    applyReap(applyInput(), ok.deps);
    const intent = ok.log.audit.find((l) => l.phase === "intent") as
      | { victims: Record<string, unknown>[] }
      | undefined;
    expect(intent?.victims).toEqual([
      { pid: 50, startToken: "t50-500", image: "node.exe" },
      { pid: 40, startToken: "t40-400", image: "node.exe" },
      { pid: 30, startToken: "t30-300", image: "node.exe" },
    ]);
    const intentAt = ok.log.calls.indexOf("audit:intent");
    const firstKill = ok.log.calls.findIndex((c) => c.startsWith("terminate:"));
    expect(intentAt).toBeGreaterThanOrEqual(0);
    expect(intentAt).toBeLessThan(firstKill);
  });

  it("U-REAP-022 lock が取れなければ何もしない", async () => {
    const { applyReap } = await loadApply();
    const { deps, log } = fakeDeps([orphanTable], [okRead()], { acquireLock: () => "busy" });
    expect(applyReap(applyInput(), deps)).toEqual({ kind: "busy" });
    expect(log.calls.some((c) => /^(terminate|remove|audit):/.test(c))).toBe(false);
  });

  it("U-REAP-023 停止の失敗・生存・観測失敗では記録を残す", async () => {
    const { applyReap } = await loadApply();
    const cases: { tables: Table[]; terminate?: TerminateResult }[] = [
      { tables: [orphanTable, afterKill], terminate: "identity_mismatch" },
      { tables: [orphanTable, afterKill], terminate: "failed" },
      { tables: [orphanTable, orphanTable] },
      { tables: [orphanTable, { kind: "query_failed", reason: "x" }] },
    ];
    for (const c of cases) {
      const { deps, log } = fakeDeps(
        c.tables,
        [okRead()],
        c.terminate ? { terminateIfIdentity: () => c.terminate as TerminateResult } : {},
      );
      const result = applyReap(applyInput(), deps);
      expect(log.removed).toEqual([]);
      expect(result.kind === "done" && result.applied[0]?.outcome).toBe("partial");
    }
  });

  it("U-REAP-024 全員の死を確かめたら記録を消す。停止は葉から、計画は取り直した表で", async () => {
    const { applyReap } = await loadApply();
    const { deps, log } = fakeDeps([orphanTable, afterKill], [okRead()]);
    const result = applyReap(applyInput(), deps);
    expect(log.calls.filter((c) => c.startsWith("terminate:"))).toEqual([
      "terminate:50",
      "terminate:40",
      "terminate:30",
    ]);
    expect(log.removed).toEqual([FILE]);
    expect(result.kind === "done" && result.applied[0]?.outcome).toBe("reaped");
    // 取り直した表で owner が生きていれば止めない (古い計画を使わない)。
    const alive = fakeDeps([{ kind: "ok", processes: baseProcs() }], [okRead()]);
    applyReap(applyInput(), alive.deps);
    expect(alive.log.calls.filter((c) => c.startsWith("terminate:"))).toEqual([]);
  });

  it("U-REAP-025 ended は archive の後に消し、invalid は消さない", async () => {
    const { applyReap } = await loadApply();
    const endedTable: Table = { kind: "ok", processes: baseProcs().filter((p) => p.pid !== 30) };
    const reads: RegistryRead[] = [
      okRead(),
      { file: "junk.json", result: { kind: "invalid", reason: "x" } },
    ];
    const ok = fakeDeps([endedTable], reads);
    applyReap(applyInput(), ok.deps);
    expect(ok.log.removed).toEqual([FILE]);
    expect(ok.log.calls.indexOf("audit:archive")).toBeLessThan(
      ok.log.calls.indexOf(`remove:${FILE}`),
    );
    const failing = fakeDeps([endedTable], reads, { appendAudit: () => false });
    applyReap(applyInput(), failing.deps);
    expect(failing.log.removed).toEqual([]);
  });

  it("U-REAP-026 報告モードは副作用を起こさない", async () => {
    const { runReapCommand } = await loadCli();
    const reads: RegistryRead[] = [
      okRead(),
      { file: "junk.json", result: { kind: "invalid", reason: "x" } },
    ];
    const { deps, log } = fakeDeps([orphanTable], reads);
    const out: string[] = [];
    const code = runReapCommand(
      { apply: false, json: true },
      {
        ...deps,
        platform: "win32",
        repoPaths: [REPO],
        listStaleSlots: () => [],
        write: (t) => out.push(t),
      },
    );
    expect(code).toBe(0);
    expect(log.calls.some((c) => /^(terminate|remove|audit):|^lock$/.test(c))).toBe(false);
  });

  it("U-REAP-027 registerProcess は一時ファイルから rename し、自分の記録だけを消す", async () => {
    const { registerProcess } = await loadRegistry();
    const dir = mkdtempSync(join(tmpdir(), "ut-tdd-reap-registry-"));
    try {
      const calls: string[] = [];
      const io: RegistryIo = {
        mkdir: (p) => fs.mkdirSync(p, { recursive: true }),
        writeFile: (p, d) => {
          calls.push(`write:${p}`);
          fs.writeFileSync(p, d);
        },
        rename: (a, b) => {
          calls.push(`rename:${a}->${b}`);
          fs.renameSync(a, b);
        },
        unlink: (p) => fs.unlinkSync(p),
      };
      fs.writeFileSync(join(dir, "other.json"), "{}");
      const result = registerProcess(
        {
          kind: "snapshot-runner",
          process: { pid: 30, startToken: "t30" },
          owner: { pid: 20, startToken: "t20" },
          worktree: REPO,
          registryDir: dir,
        },
        io,
      );
      expect(result.kind).toBe("registered");
      if (result.kind !== "registered") return;
      const final = join(dir, `${result.entryId}.json`);
      expect(calls[0]?.startsWith("write:")).toBe(true);
      expect(calls[0]).not.toBe(`write:${final}`);
      expect(calls[1]).toBe(`rename:${calls[0]?.slice("write:".length)}->${final}`);
      expect(JSON.parse(readFileSync(final, "utf8")).entryId).toBe(result.entryId);
      result.unregister();
      expect(() => result.unregister()).not.toThrow();
      expect(readdirSync(dir)).toEqual(["other.json"]);
      const failing = registerProcess(
        {
          kind: "snapshot-runner",
          process: { pid: 30, startToken: "t30" },
          owner: { pid: 20, startToken: "t20" },
          worktree: REPO,
          registryDir: dir,
        },
        {
          ...io,
          writeFile: () => {
            throw new Error("disk full");
          },
        },
      );
      expect(failing.kind).toBe("unavailable");
    } finally {
      removeTestTree(dir);
    }
  });

  it("U-REAP-029 CLI の JSON の区分と終了コード", async () => {
    const { runReapCommand } = await loadCli();
    const run = (apply: boolean, deps: ApplyDeps) => {
      const out: string[] = [];
      const code = runReapCommand(
        { apply, json: true },
        {
          ...deps,
          platform: "win32",
          repoPaths: [REPO],
          listStaleSlots: () => [{ slot_id: "s" }],
          write: (t) => out.push(t),
        },
      );
      return { code, json: JSON.parse(out.join("")) as Record<string, unknown> };
    };
    const procs = [...withoutOwner(), proc(70, 999, 700)];
    const report = run(false, fakeDeps([{ kind: "ok", processes: procs }], [okRead()]).deps);
    expect(report.code).toBe(0);
    expect(Object.keys(report.json)).toEqual(
      expect.arrayContaining(["registered", "suspects", "staleSlots"]),
    );
    expect(
      run(true, fakeDeps([orphanTable], [okRead()], { acquireLock: () => "busy" }).deps).code,
    ).toBe(2);
    expect(run(true, fakeDeps([orphanTable, orphanTable], [okRead()]).deps).code).toBe(1);
    expect(run(true, fakeDeps([orphanTable, afterKill], [okRead()]).deps).code).toBe(0);
  });
});

describe("process reap — 記録の読み取り", () => {
  it("U-REAP-030 readProcessRegistry は不正な名前・リンク・ディレクトリを読まず消さない", async () => {
    const { readProcessRegistry } = await loadRegistry();
    const dir = mkdtempSync(join(tmpdir(), "ut-tdd-reap-read-"));
    const outside = mkdtempSync(join(tmpdir(), "ut-tdd-reap-outside-"));
    try {
      const valid = entry();
      const linkId = "2b5c3a52-7d1e-4a51-9a3e-2f6f1c1d9e03";
      const dirId = "3b5c3a52-7d1e-4a51-9a3e-2f6f1c1d9e04";
      const otherId = "4b5c3a52-7d1e-4a51-9a3e-2f6f1c1d9e05";
      fs.writeFileSync(join(dir, FILE), JSON.stringify(valid));
      fs.writeFileSync(join(dir, "not-a-uuid.json"), JSON.stringify(valid));
      fs.writeFileSync(join(outside, "target.json"), JSON.stringify(entry({ entryId: linkId })));
      fs.symlinkSync(outside, join(dir, `${linkId}.json`), "junction");
      fs.mkdirSync(join(dir, `${dirId}.json`));
      fs.writeFileSync(join(dir, `${otherId}.json`), JSON.stringify(valid));
      fs.mkdirSync(join(dir, "reap.lock"));
      fs.writeFileSync(join(dir, `${FILE}.tmp-123`), "{");
      const before = readdirSync(dir).sort();
      const reads = readProcessRegistry(dir);
      const byFile = new Map(reads.map((r) => [r.file, r.result.kind]));
      expect(byFile.get(FILE)).toBe("ok");
      expect(byFile.get("not-a-uuid.json")).toBe("invalid");
      expect(byFile.get(`${linkId}.json`)).toBe("invalid");
      expect(byFile.get(`${dirId}.json`)).toBe("invalid");
      // 名前と中身の entryId が違う記録も読まない。
      expect(byFile.get(`${otherId}.json`)).toBe("invalid");
      expect(byFile.has("reap.lock")).toBe(false);
      expect(byFile.has(`${FILE}.tmp-123`)).toBe(false);
      expect(readdirSync(dir).sort()).toEqual(before);
      expect(readdirSync(outside)).toEqual(["target.json"]);
    } finally {
      const link = join(dir, "2b5c3a52-7d1e-4a51-9a3e-2f6f1c1d9e03.json");
      try {
        fs.unlinkSync(link);
      } catch {
        try {
          fs.rmdirSync(link);
        } catch {
          // junction が無い
        }
      }
      removeTestTree(dir);
      removeTestTree(outside);
    }
  });
  it("U-REAP-030 readProcessRegistry は通常のファイルへのリンクも io の lstat で判定し読まない", async () => {
    const { readProcessRegistry } = await loadRegistry();
    const dir = mkdtempSync(join(tmpdir(), "ut-tdd-reap-read-io-"));
    try {
      const linkId = "5b5c3a52-7d1e-4a51-9a3e-2f6f1c1d9e06";
      fs.writeFileSync(join(dir, FILE), JSON.stringify(entry()));
      // 実体は読める正しい記録。io の lstat だけが「通常のファイルへのリンク」と答える。
      fs.writeFileSync(join(dir, `${linkId}.json`), JSON.stringify(entry({ entryId: linkId })));
      const read: string[] = [];
      const io: RegistryReadIo = {
        readdir: (path) => fs.readdirSync(path),
        lstat: (path) =>
          path.endsWith(`${linkId}.json`)
            ? { isFile: () => false, isSymbolicLink: () => true }
            : fs.lstatSync(path),
        readFile: (path) => {
          read.push(path);
          return fs.readFileSync(path, "utf8");
        },
      };
      const byFile = new Map(readProcessRegistry(dir, io).map((r) => [r.file, r.result.kind]));
      expect(byFile.get(FILE)).toBe("ok");
      expect(byFile.get(`${linkId}.json`)).toBe("invalid");
      expect(read.some((p) => p.endsWith(`${linkId}.json`))).toBe(false);
    } finally {
      removeTestTree(dir);
    }
  });
});

describe.runIf(process.platform === "win32")("process reap — Windows の実プロセス", () => {
  it("U-REAP-028 照合した 1 プロセスだけを止める", async () => {
    const { observeProcessTable, terminateIfIdentity } = await loadPort();
    // a は自分の子 (孫) を起動する。a を止めても孫は止まらないこと (木ごと止めない) を確かめる。
    // 孫は detached で起動する。libuv は detached でない子を kill-on-close の job に入れ、親の終了で OS が止めるため。
    const parentScript =
      "require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore', windowsHide: true }); setInterval(() => {}, 1000)";
    const children = [
      parentScript,
      "setInterval(() => {}, 1000)",
      "setInterval(() => {}, 1000)",
    ].map((script) =>
      spawn(process.execPath, ["-e", script], {
        // 取り残しても snapshot を cwd で掴まないようにする (孫も引き継ぐ、#2868)。
        cwd: tmpdir(),
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      }),
    );
    let grandchildPid: number | null = null;
    // CI の高負荷では CIM の 1 回の取得が port の上限 (10 秒 × 2) を超えることがあるので、取り直す。
    const observeOk = async (): Promise<Table> => {
      let table = observeProcessTable();
      for (let i = 0; i < 5 && table.kind !== "ok"; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        table = observeProcessTable();
      }
      return table;
    };
    try {
      let table = await observeOk();
      for (let i = 0; i < 10 && table.kind === "ok"; i++) {
        const found = table.processes.find((p) => p.ppid === children[0]?.pid);
        if (found) {
          grandchildPid = found.pid;
          break;
        }
        await new Promise((r) => setTimeout(r, 500));
        table = await observeOk();
      }
      expect(table.kind).toBe("ok");
      if (table.kind !== "ok") return;
      expect(grandchildPid).not.toBeNull();
      const rows = children.map((c) => table.processes.find((p) => p.pid === c.pid) as Proc);
      const [a, b, c] = rows as [Proc, Proc, Proc];
      expect(terminateIfIdentity(a, HOSTS)).toBe("terminated");
      // 形式が正しい (数字だけの) 別の token。start 時刻の照合そのものを検査する
      const wrongToken = String(BigInt(b.startToken as string) + 1n);
      expect(terminateIfIdentity({ pid: b.pid, startToken: wrongToken }, HOSTS)).toBe(
        "identity_mismatch",
      );
      expect(terminateIfIdentity(c, [...HOSTS, c.image])).toBe("protected");
      const after = await observeOk();
      expect(after.kind).toBe("ok");
      if (after.kind !== "ok") return;
      const alive = new Set(after.processes.map((p) => p.pid));
      expect(alive.has(a.pid)).toBe(false);
      expect(alive.has(grandchildPid as number)).toBe(true);
      expect(alive.has(b.pid)).toBe(true);
      expect(alive.has(c.pid)).toBe(true);
    } finally {
      for (const pid of [...children.map((c) => c.pid), grandchildPid]) {
        try {
          if (pid) process.kill(pid);
        } catch {
          // 既に止まっている
        }
      }
    }
  }, 600_000);
});
