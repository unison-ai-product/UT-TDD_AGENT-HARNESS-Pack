/**
 * issue #2084 Red: ロードマップの正本 (FR-081 / AC-097)。
 * 契約: docs/design/harness/L6-function-design/roadmap-canonical.md
 * test-design: docs/test-design/harness/L7-roadmap-canonical-test-design.md の
 * CANDIDATE-U-RMAP-001〜016。
 *
 * 実装 (Green) の PR で `it.fails` を `it` に戻す。実装 module が無い間は、各 oracle の最初の
 * assertion (関数が存在すること、または実装が置く file / 配線が在ること) で赤になる。fixture の
 * 健全性は、実装に依存しない通常テストで先に確かめる。
 * 期待値は literal で持ち、実装の定数から組み立てない。
 */
import { afterAll, describe, expect, it } from "vitest";
import { moduleLoadState } from "./support/human-free-acceptance-fixtures.ts";
import {
  base,
  CASES_002,
  CODE_ORDER,
  catalog,
  cleanupTempRoots,
  cycle,
  EMBEDDED_005,
  exitOf,
  fn,
  ioOf,
  type Json,
  KEYED_005,
  loadModule,
  MODULE_PATH,
  RESOLVED,
  ROADMAP_PATH,
  resolver,
  STATIC_VIOLATING,
  setExit,
  setParent,
  setTitle,
  snapshotFile,
  stages,
  staticCodes,
  uniq,
  type Violation,
  with_,
} from "./support/roadmap-canonical-fixtures.ts";

afterAll(cleanupTempRoots);

describe("Issue #2084 Red: ロードマップの正本の静的検査と終了符号 (AC-097 (a)〜(d))", () => {
  it("precondition: 基準の fixture は L7 §3 の想定どおり", () => {
    const r = base();
    expect(stages(r).map((s) => [s.id, s.parent_issue, s.lane])).toEqual([
      ["S01", 3101, "control"],
      ["S02", 3102, "claude"],
      ["S03", 2084, "codex"],
    ]);
    for (const s of stages(r)) expect((s.exit as unknown[]).length).toBeGreaterThan(0);
    expect(JSON.stringify(r)).not.toMatch(/#\d|issues\/\d/);
    expect([2069, 9999, 7777].map((n) => RESOLVED[n].kind)).toEqual([
      "pull_request",
      "not_found",
      "unavailable",
    ]);
    expect(catalog().fileExists("scripts/fixture-marker.mjs")).toBe(true);
    expect(catalog().fileExists("no-such.mjs")).toBe(false);
  });

  it("precondition: L7 に oracle 001〜016 が全て宣言されている", () => {
    const l7 = snapshotFile("docs/test-design/harness/L7-roadmap-canonical-test-design.md");
    for (let n = 1; n <= 16; n++) {
      const id = `CANDIDATE-U-RMAP-${String(n).padStart(3, "0")}`;
      expect(l7).toContain(`| \`${id}\` |`);
    }
  });

  it("precondition: 親 Issue の解決表は open / closed を区別する", async () => {
    const res = resolver();
    expect(await res.lookup(3101)).toEqual({ kind: "issue", state: "closed" });
    expect(await res.lookup(3102)).toEqual({ kind: "issue", state: "open" });
    expect(await res.lookup(2084)).toEqual({ kind: "issue", state: "open" });
  });

  it("precondition: 違反の fixture は 28 件で、全て基準と異なり互いに異なる", () => {
    expect(STATIC_VIOLATING).toHaveLength(28);
    const keys = STATIC_VIOLATING.map((r) => JSON.stringify(r));
    expect(new Set(keys).size).toBe(28);
    expect(keys).not.toContain(JSON.stringify(base()));
  });

  it("precondition: 実装の module は、在るなら読み込める", async () => {
    expect(["absent", "loaded"]).toContain(await moduleLoadState(MODULE_PATH, loadModule));
  });

  it.fails("CANDIDATE-U-RMAP-001: 依存の循環と自己参照は RM-CYCLE", async () => {
    const check = await fn("checkRoadmap");
    const cyclic = with_(cycle);
    const found = check(cyclic, catalog()).filter((v) => v.code === "RM-CYCLE");
    expect(found).toHaveLength(1);
    expect(found[0].detail).toContain("S01, S02, S03, S01");
    expect(found[0].detail.split("S01, S02, S03, S01")).toHaveLength(2);
    const selfRef = with_((r) => {
      stages(r)[1].depends_on = ["S02"];
    });
    expect(check(selfRef, catalog()).map((v) => v.code)).toContain("RM-CYCLE");
    expect((await exitOf(cyclic)).exitCode).toBe(1);
    expect((await exitOf(selfRef)).exitCode).toBe(1);
  });

  it.fails("CANDIDATE-U-RMAP-002: 出口が文章だけ・空・文章を包んだだけは違反", async () => {
    expect((await staticCodes(base())).codes).toEqual([]);
    for (const [label, input, code] of CASES_002) {
      expect([label, uniq((await staticCodes(input)).codes)]).toEqual([label, [code]]);
      expect([label, (await exitOf(input)).exitCode]).toEqual([label, 1]);
    }
  });

  it.fails("CANDIDATE-U-RMAP-003: 存在しない検査 ID は違反、台帳外でも宣言された ID は通る", async () => {
    const unknown = with_(setExit([{ kind: "oracle", id: "UTV4-AC-999" }]));
    expect((await staticCodes(unknown)).codes).toEqual(["RM-COND-UNKNOWN-ORACLE"]);
    expect((await exitOf(unknown)).exitCode).toBe(1);
    expect((await staticCodes(base())).codes).toEqual([]);
  });

  it.fails("CANDIDATE-U-RMAP-004: 存在しない・PR・重複する親 Issue は違反", async () => {
    const verify = await fn("verifyParents");
    for (const parent of [9999, 2069]) {
      const r = with_(setParent(1, parent));
      const got = await verify(r, resolver());
      expect(got.kind).toBe("checked");
      expect((got as { violations: Violation[] }).violations.map((v) => v.code)).toEqual([
        "RM-PARENT-MISSING",
      ]);
      expect((await exitOf(r)).exitCode).toBe(1);
    }
    const dup = with_(setParent(0, 3102));
    const dups = (await fn("checkRoadmap"))(dup, catalog());
    expect(dups).toHaveLength(1);
    expect(dups[0]).toMatchObject({
      code: "RM-PARENT-DUP",
      stage: "S02",
      path: "stages[1].parent_issue",
    });
    expect(dups[0].detail).toContain("S01");
    expect((await exitOf(dup)).exitCode).toBe(1);
    expect(await verify(base(), resolver())).toEqual({ kind: "checked", violations: [] });
  });

  it.fails("CANDIDATE-U-RMAP-005: Issue の割り当ての混入は違反、版の番号は許す", async () => {
    for (const [label, input] of EMBEDDED_005) {
      const got = await staticCodes(input);
      expect([label, got.phase, uniq(got.codes)]).toEqual([label, "check", ["RM-ASSIGN-EMBEDDED"]]);
    }
    for (const [label, key, value] of [
      ["i", "issues", [3001, 3002]],
      ["ii", "children", [3001]],
    ] as const) {
      const got = await staticCodes(
        with_((r) => {
          stages(r)[1][key] = value;
        }),
      );
      expect([label, got.phase, uniq(got.codes)]).toEqual([label, "load", ["RM-ASSIGN-KEY"]]);
    }
    const note = await staticCodes(
      with_((r) => {
        stages(r)[1].note = "x";
      }),
    );
    expect([note.phase, uniq(note.codes)]).toEqual(["load", ["RM-SHAPE"]]);
    expect((await staticCodes(with_(setTitle("canary.14 の工程")))).codes).toEqual([]);
    const both = await staticCodes(
      with_((r) => {
        stages(r)[1].issues = [3001];
        stages(r)[1].title = "S02 (#3001)";
      }),
    );
    expect([both.phase, both.codes]).toEqual(["load", ["RM-ASSIGN-KEY"]]);
    for (const [label, input] of [...EMBEDDED_005, ...KEYED_005])
      expect([label, (await exitOf(input)).exitCode]).toEqual([label, 1]);
  });

  it.fails("CANDIDATE-U-RMAP-006: 正しい正本は pass する", async () => {
    const loaded = (await fn("loadRoadmap"))(ROADMAP_PATH, ioOf(base()));
    expect(loaded.kind).toBe("ok");
    const roadmap = (loaded as { roadmap: Json }).roadmap;
    expect((await fn("checkRoadmap"))(roadmap, catalog())).toEqual([]);
    expect(await (await fn("verifyParents"))(base(), resolver())).toEqual({
      kind: "checked",
      violations: [],
    });
    expect((await exitOf(base())).exitCode).toBe(0);
  });

  it.fails("CANDIDATE-U-RMAP-007: 親 Issue を確認できないときは違反と区別して非 0", async () => {
    const down = with_(setParent(1, 7777));
    expect(await (await fn("verifyParents"))(down, resolver())).toEqual({
      kind: "unavailable",
      unresolved: [7777],
    });
    expect((await exitOf(down)).exitCode).toBe(3);
    const res = resolver();
    expect((await exitOf(down, { offline: true, res })).exitCode).toBe(4);
    expect(res.calls).toEqual([]);
    const missing = ioOf(base(), "elsewhere.json");
    expect((await fn("loadRoadmap"))(ROADMAP_PATH, missing).kind).toBe("unreadable");
    expect((await exitOf(base(), { io: missing })).exitCode).toBe(3);
  });

  it.fails("CANDIDATE-U-RMAP-008: 同じ入力は同じ順序で同じ違反を返す", async () => {
    const multi = with_((r) => {
      cycle(r);
      stages(r)[1].exit = [];
      stages(r)[0].parent_issue = 3102;
    });
    const check = await fn("checkRoadmap");
    const first = check(multi, catalog());
    expect(JSON.stringify(check(multi, catalog()))).toBe(JSON.stringify(first));
    expect(new Set(first.map((v) => v.code))).toEqual(
      new Set(["RM-CYCLE", "RM-EXIT-EMPTY", "RM-PARENT-DUP"]),
    );
    const rank = (v: Violation) => [
      v.stage === null ? -1 : ["S01", "S02", "S03"].indexOf(v.stage),
      CODE_ORDER.indexOf(v.code),
    ];
    for (let i = 1; i < first.length; i++) {
      const [a, b] = [rank(first[i - 1]), rank(first[i])];
      expect(a[0] < b[0] || (a[0] === b[0] && a[1] <= b[1])).toBe(true);
    }
  });

  it.fails("CANDIDATE-U-RMAP-012: 工程 id の重複と未定義の依存は違反", async () => {
    const dupId = with_((r) => {
      stages(r).push(structuredClone(stages(r)[1]));
    });
    expect((await staticCodes(dupId)).codes).toContain("RM-ID-DUP");
    const unknown = with_((r) => {
      stages(r)[2].depends_on = ["S99"];
    });
    expect((await staticCodes(unknown)).codes).toEqual(["RM-DEP-UNKNOWN"]);
    expect((await exitOf(dupId)).exitCode).toBe(1);
    expect((await exitOf(unknown)).exitCode).toBe(1);
  });
});
