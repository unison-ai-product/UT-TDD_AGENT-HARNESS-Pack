/**
 * 残ったプロセスの回収 (reap、issue #1459) の oracle (判定)。
 * 契約: dev/docs/design/harness/L6-function-design/process-reap.md、
 * 対の oracle は dev/docs/test-design/harness/L7-unit/L7-process-reap-test-design.md (§3)。
 *
 * 実装: src/runtime/process-reap.ts ほか (L6 §11 の 2)。
 */
import { describe, expect, it } from "vitest";
import {
  baseProcs,
  entry,
  FILE,
  input,
  loadReap,
  okRead,
  only,
  pids,
  proc,
  replace,
  type Table,
  withoutOwner,
} from "./support/process-reap-fixture.ts";

describe("process reap — 判定 (純関数)", () => {
  it("U-REAP-001 parseRegistryEntry は正しい記録だけを ok にする", async () => {
    const { parseRegistryEntry } = await loadReap();
    expect(parseRegistryEntry(JSON.stringify(entry())).kind).toBe("ok");
    const broken = [
      "{not json",
      JSON.stringify({ ...entry(), schema: 2 }),
      JSON.stringify(entry({ process: { pid: 30, startToken: "" } })),
      JSON.stringify(entry({ owner: { pid: 0, startToken: "t" } })),
      JSON.stringify({ ...entry(), kind: "doctor" }),
    ];
    for (const text of broken) {
      const result = parseRegistryEntry(text);
      expect(result.kind).toBe("invalid");
      if (result.kind === "invalid") expect(result.reason.length).toBeGreaterThan(0);
    }
  });

  it("U-REAP-002 表が取れないときは unknown と invalid だけを返す", async () => {
    const { planReap } = await loadReap();
    const plan = planReap({
      ...input(baseProcs(), [
        okRead(),
        { file: "b.json", result: { kind: "invalid", reason: "x" } },
      ]),
      table: { kind: "query_failed", reason: "timeout" },
    });
    const byFile = new Map(plan.registered.map((r) => [r.file, r]));
    expect(byFile.get(FILE)?.status).toBe("unknown");
    expect(byFile.get(FILE)?.reason).toBe("query_failed");
    expect(byFile.get("b.json")?.status).toBe("invalid");
    expect(plan.registered.every((r) => r.victims.length === 0)).toBe(true);
    expect(plan.suspects).toEqual([]);
  });

  it("U-REAP-003 記録の process が死んでいれば ended で victims は空", async () => {
    const { planReap } = await loadReap();
    const absent = only(planReap(input(baseProcs().filter((p) => p.pid !== 30))));
    expect(absent.status).toBe("ended");
    expect(absent.victims).toEqual([]);
    const reused = only(
      planReap(input(replace(baseProcs(), { ...proc(30, 20, 300), startToken: "other" }))),
    );
    expect(reused.status).toBe("ended");
    expect(reused.victims).toEqual([]);
  });

  it("U-REAP-004 owner が生きていれば running", async () => {
    const { planReap } = await loadReap();
    const r = only(planReap(input(baseProcs())));
    expect(r.status).toBe("running");
    expect(r.victims).toEqual([]);
  });

  it("U-REAP-005 startToken の null は unknown に倒す", async () => {
    const { planReap } = await loadReap();
    const ownerNull = only(
      planReap(input(replace(baseProcs(), { ...proc(20, 10, 200), startToken: null }))),
    );
    expect(ownerNull.status).toBe("unknown");
    expect(ownerNull.reason).toBe("owner_unknown");
    const processNull = only(
      planReap(input(replace(baseProcs(), { ...proc(30, 20, 300), startToken: null }))),
    );
    expect(processNull.status).toBe("unknown");
    expect(processNull.reason).toBe("process_unknown");
  });

  it("U-REAP-006 owner が死に host 祖先が無ければ orphan、victims は葉から順", async () => {
    const { planReap } = await loadReap();
    const r = only(planReap(input(withoutOwner())));
    expect(r.status).toBe("orphan");
    expect(pids(r.victims)).toEqual([50, 40, 30]);
    expect(r.victims.map((v) => v.startToken)).toEqual(["t50-500", "t40-400", "t30-300"]);
  });

  it("U-REAP-006b 枝分かれした木は深さの降順、同じ深さは pid の昇順", async () => {
    const { planReap } = await loadReap();
    const procs = [...withoutOwner(), proc(35, 30, 350), proc(60, 35, 600)];
    const r = only(planReap(input(procs)));
    expect(r.status).toBe("orphan");
    expect(pids(r.victims)).toEqual([50, 60, 35, 40, 30]);
  });

  it("U-REAP-007 owner の pid が再利用されていれば owner は死んでいる", async () => {
    const { planReap } = await loadReap();
    const r = only(planReap(input(replace(baseProcs(), proc(20, 10, 350)))));
    expect(r.status).toBe("orphan");
    expect(pids(r.victims)).toEqual([50, 40, 30]);
  });

  it("U-REAP-008 生きている host 祖先があれば running (host_ancestor)", async () => {
    const { planReap } = await loadReap();
    const procs = replace([...withoutOwner(), proc(11, 1, 150, "claude.exe")], proc(30, 11, 300));
    const r = only(planReap(input(procs)));
    expect(r.status).toBe("running");
    expect(r.reason).toBe("host_ancestor");
  });

  it("U-REAP-009 process より後に始まった host は祖先ではない", async () => {
    const { planReap } = await loadReap();
    const r = only(planReap(input(replace(baseProcs(), proc(20, 1, 350, "claude.exe")))));
    expect(r.status).toBe("orphan");
  });

  it("U-REAP-010 親の候補の順序が不明なら tree_unknown", async () => {
    const { planReap } = await loadReap();
    const procs = replace(baseProcs(), { ...proc(20, 10, null), startToken: "reused" });
    const r = only(planReap(input(procs)));
    expect(r.status).toBe("unknown");
    expect(r.reason).toBe("tree_unknown");
    expect(r.victims).toEqual([]);
  });

  it("U-REAP-011 子の順序が不明なら tree_unknown", async () => {
    const { planReap } = await loadReap();
    const procs = replace(withoutOwner(), { ...proc(40, 30, null), startToken: "t40" });
    const r = only(planReap(input(procs)));
    expect(r.status).toBe("unknown");
    expect(r.reason).toBe("tree_unknown");
  });

  it("U-REAP-012 process より前に始まった ppid 一致の行は子孫ではない", async () => {
    const { planReap } = await loadReap();
    const r = only(planReap(input([...withoutOwner(), proc(60, 30, 250)])));
    expect(r.status).toBe("orphan");
    expect(pids(r.victims)).not.toContain(60);
  });

  it("U-REAP-013 木の中に host があれば protected", async () => {
    const { planReap } = await loadReap();
    const r = only(planReap(input(replace(withoutOwner(), proc(40, 30, 400, "codex.exe")))));
    expect(r.status).toBe("protected");
    expect(r.victims).toEqual([]);
  });

  it("U-REAP-014 self とその祖先を止めない", async () => {
    const { planReap } = await loadReap();
    const selfUnder = only(planReap(input(replace(withoutOwner(), proc(90, 40, 900)))));
    expect(selfUnder.status).toBe("protected");
    const selfUnknown = only(
      planReap(input(replace(withoutOwner(), proc(10, 1, null, "codex.exe")))),
    );
    expect(selfUnknown.status).toBe("protected");
    expect(selfUnknown.victims).toEqual([]);
  });

  it("U-REAP-015 invalid の記録は判定に使わない", async () => {
    const { planReap } = await loadReap();
    const plan = planReap(
      input(withoutOwner(), [
        { file: "not-a-uuid.json", result: { kind: "invalid", reason: "name" } },
      ]),
    );
    const r = only(plan);
    expect(r.status).toBe("invalid");
    expect(r.victims).toEqual([]);
  });

  it("U-REAP-016 親の鎖の循環は tree_unknown", async () => {
    const { planReap } = await loadReap();
    const procs = [
      ...withoutOwner(),
      { ...proc(20, 21, 250), startToken: "reused" },
      proc(21, 20, 250),
    ];
    const r = only(planReap(input(procs)));
    expect(r.status).toBe("unknown");
    expect(r.reason).toBe("tree_unknown");
  });

  it("U-REAP-017 記録に無い候補は条件を全て満たすものだけを報告する", async () => {
    const { planReap } = await loadReap();
    const a = { ...proc(70, 999, 700), commandLine: "node C:\\DEV\\Repo\\scripts\\run.ts" };
    const b = proc(71, 10, 710);
    const c = { ...proc(72, 999, 720, "chrome.exe") };
    const f = { ...proc(73, 999, 730), commandLine: null };
    const procs = [...withoutOwner(), a, b, c, f];
    const plan = planReap(input(procs));
    expect(plan.suspects.map((s) => s.pid)).toEqual([70]);
    // (d) self の祖先 (10) と (e) 記録の victims (30/40/50) は候補にならない。
    expect(plan.suspects.map((s) => s.pid)).not.toContain(30);
  });

  it("U-REAP-018 入力の順に依らず同じ出力を返す", async () => {
    const { planReap } = await loadReap();
    const other = entry({ entryId: "1b5c3a52-7d1e-4a51-9a3e-2f6f1c1d9e02" });
    const reads = [okRead(), okRead(other, `${other.entryId}.json`)];
    const procs = [...withoutOwner(), { ...proc(70, 999, 700) }, { ...proc(71, 999, 710) }];
    const first = planReap(input(procs, reads));
    const second = planReap(input([...procs].reverse(), [...reads].reverse()));
    expect(second).toEqual(first);
    expect(first.registered.map((r) => r.file)).toEqual(
      [...first.registered.map((r) => r.file)].sort(),
    );
  });

  it("U-REAP-019 classifyLiveness の 6 通り", async () => {
    const { classifyLiveness } = await loadReap();
    const table: Table = {
      kind: "ok",
      processes: [proc(30, 20, 300), { ...proc(31, 20, 310), startToken: null }],
    };
    expect(
      classifyLiveness({ pid: 30, startToken: "t30-300" }, { kind: "query_failed", reason: "x" }),
    ).toBe("unknown");
    expect(classifyLiveness({ pid: 99, startToken: "t" }, table)).toBe("dead");
    expect(classifyLiveness({ pid: 30, startToken: "t30-300" }, table)).toBe("alive");
    expect(classifyLiveness({ pid: 30, startToken: "other" }, table)).toBe("dead");
    expect(classifyLiveness({ pid: 30, startToken: null }, table)).toBe("unknown");
    expect(classifyLiveness({ pid: 31, startToken: "t31" }, table)).toBe("unknown");
  });
});
