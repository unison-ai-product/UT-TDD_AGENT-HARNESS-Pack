/**
 * 工程間の 4 条件 (L6 roadmap-canonical §3.4、roadmap-next §4.1 の 1。#1078 の決定 1)。
 * CANDIDATE-U-RMAP-017〜019、CANDIDATE-U-RMNEXT-033。
 * 期待値は literal で持ち、実装の定数から組み立てない。
 */
import { describe, expect, it } from "vitest";
import { checkRoadmap, loadRoadmap } from "../src/roadmap/canonical.ts";
import { type EntryDeps, evaluateStageEntry } from "../src/roadmap/next.ts";
import type { Roadmap, Stage } from "../src/roadmap/schema.ts";
import {
  catalog,
  ioOf,
  type Json,
  ROADMAP_PATH,
  snapshotFile,
  stages,
  with_,
} from "./support/roadmap-canonical-fixtures.ts";

type Violation = { code: string; path: string; detail: string };

function loadOk(r: Json): Roadmap {
  const loaded = loadRoadmap(ROADMAP_PATH, ioOf(r));
  expect(loaded.kind).toBe("ok");
  return (loaded as { roadmap: Roadmap }).roadmap;
}

function checked(r: Json): Violation[] {
  return checkRoadmap(loadOk(r), catalog());
}

function loadCodes(r: Json): string[] {
  const loaded = loadRoadmap(ROADMAP_PATH, ioOf(r));
  return loaded.kind === "violations" ? loaded.violations.map((v) => v.code) : [];
}

describe("roadmap の 4 条件 (#1078)", () => {
  it("CANDIDATE-U-RMAP-017: start_after の形と既定", () => {
    const omitted = loadOk(with_(() => {}));
    expect(Object.hasOwn(omitted.stages[2], "start_after")).toBe(false);
    expect(checkRoadmap(omitted, catalog())).toEqual([]);

    expect(
      checked(
        with_((r) => {
          stages(r)[2].start_after = ["S01"];
        }),
      ),
    ).toEqual([]);

    const empty = loadOk(
      with_((r) => {
        stages(r)[2].start_after = [];
      }),
    );
    expect(empty.stages[2].start_after).toEqual([]);
    expect(checkRoadmap(empty, catalog())).toEqual([]);

    const unknown = checked(
      with_((r) => {
        stages(r)[2].start_after = ["S99"];
      }),
    );
    expect(unknown.map((v) => [v.code, v.path])).toEqual([
      ["RM-DEP-UNKNOWN", "stages[2].start_after[0]"],
    ]);

    for (const bad of ["S01", [1]])
      expect(
        loadCodes(
          with_((r) => {
            stages(r)[2].start_after = bad;
          }),
        ),
      ).toContain("RM-SHAPE");
  });

  it("CANDIDATE-U-RMAP-018: 着手と公開の 2 つのグラフの循環を別々に調べる", () => {
    const startCycle = checked(
      with_((r) => {
        stages(r)[0].start_after = ["S03"];
      }),
    ).filter((v) => v.code === "RM-CYCLE");
    expect(startCycle).toHaveLength(1);
    expect(startCycle[0].detail).toContain("S01, S03, S02, S01");
    expect(startCycle[0].detail.split("S01, S03, S02, S01")).toHaveLength(2);
    // 循環の由来が着手のグラフなので、診断は start_after を指す (#2762)
    expect(startCycle[0].path).toBe("stages[0].start_after");
    expect(startCycle[0].detail).toContain("start_after");

    expect(
      checked(
        with_((r) => {
          stages(r)[0].start_after = ["S02"];
          stages(r)[1].start_after = [];
        }),
      ),
    ).toEqual([]);

    const publishCycle = checked(
      with_((r) => {
        for (const s of stages(r)) s.start_after = [];
        stages(r)[0].depends_on = ["S03"];
      }),
    ).filter((v) => v.code === "RM-CYCLE");
    expect(publishCycle).toHaveLength(1);
    expect(publishCycle[0].path).toBe("stages[0].depends_on");
    expect(publishCycle[0].detail).toContain("depends_on");
  });

  it("CANDIDATE-U-RMAP-019: 実 file の 4 条件の値 (L6 §3.4 の工程 ②〜⑦ の表)", () => {
    const loaded = loadRoadmap(ROADMAP_PATH, { readText: () => snapshotFile(ROADMAP_PATH) });
    expect(loaded.kind).toBe("ok");
    const roadmap = (loaded as { roadmap: Roadmap }).roadmap;
    const byId = new Map(roadmap.stages.map((s) => [s.id, s]));
    expect(byId.get("S03")?.start_after).toEqual(["S01"]);
    for (const id of ["S04", "S05", "S06", "S07"])
      expect([id, byId.get(id)?.start_after]).toEqual([id, []]);
    for (const id of ["S02", "S08", "S09", "S10", "S11"])
      expect([id, Object.hasOwn(byId.get(id) ?? {}, "start_after")]).toEqual([id, false]);
    const serial = roadmap.stages.slice(1).map((s) => [s.id, s.depends_on]);
    expect(serial).toEqual([
      ["S02", ["S01"]],
      ["S03", ["S02"]],
      ["S04", ["S03"]],
      ["S05", ["S04"]],
      ["S06", ["S05"]],
      ["S07", ["S06"]],
      ["S08", ["S07"]],
      ["S09", ["S08"]],
      ["S10", ["S09"]],
      ["S11", ["S10"]],
    ]);
  });

  it("CANDIDATE-U-RMNEXT-033: 着手条件の先行工程は start_after ?? depends_on", () => {
    const parents: Record<number, "OPEN" | "CLOSED" | "unknown"> = { 1: "CLOSED", 2: "OPEN" };
    const asked: number[] = [];
    const s = (id: string, parent: number, over: Partial<Stage> = {}): Stage => ({
      id,
      title: id,
      parent_issue: parent,
      lane: "control",
      depends_on: [],
      entry: [],
      exit: [{ kind: "oracle", id: "X" }],
      ...over,
    });
    const all = [s("S01", 1), s("S02", 2, { depends_on: ["S01"] })];
    const deps = (verdict: "pass" | "fail" = "pass"): EntryDeps => ({
      runCommand: () => ({ exit: 0 }),
      oracleVerdict: () => verdict,
      parentIssueState: (n) => {
        asked.push(n);
        return parents[n] ?? "unknown";
      },
      stageById: (id) => all.find((x) => x.id === id),
      nowMs: () => 0,
    });
    const s03 = (over: Partial<Stage> = {}) => s("S03", 3, { depends_on: ["S02"], ...over });

    expect(evaluateStageEntry(s03(), deps())).toBe("unmet");
    asked.length = 0;
    expect(evaluateStageEntry(s03({ start_after: ["S01"] }), deps())).toBe("met");
    expect(evaluateStageEntry(s03({ start_after: [] }), deps())).toBe("met");
    expect(
      evaluateStageEntry(
        s03({ start_after: ["S01"], entry: [{ kind: "oracle", id: "X" }] }),
        deps("fail"),
      ),
    ).toBe("unmet");
    parents[1] = "unknown";
    expect(evaluateStageEntry(s03({ start_after: ["S01"] }), deps())).toBe("unknown");
    parents[1] = "OPEN";
    expect(evaluateStageEntry(s03({ start_after: ["S01"], entry: [] }), deps())).toBe("unmet");
    expect(asked).not.toContain(2);
  });
});
