import { describe, expect, it } from "vitest";
import {
  type IssueSpec,
  makeInput,
  NONE_LINE,
  pr,
  type RoadmapNextInput,
  type RoadmapNextResult,
  reorder,
  STALLS_UNAVAILABLE_LINE,
} from "./support/roadmap-next-red-fixture.ts";
import {
  api,
  baseSpecs,
  emptyQueueSpecs,
  lines,
  reasonOf,
  run,
  spec,
} from "./support/roadmap-next-red-harness.ts";

describe("issue #2111 Red: roadmap next 純粋関数 (続き)", () => {
  it.fails("CANDIDATE-U-RMNEXT-010 (AC-098 j): an empty queue prints one line without numbers", async () => {
    const r = await run(makeInput(emptyQueueSpecs()));
    expect(r.result.outcome).toBe("none");
    expect(lines(r.text.stdout)).toEqual([NONE_LINE]);
    expect(r.text.stdout).not.toMatch(/[#0-9]/);
    expect(r.text.stderr).toEqual([]);
    expect(r.exit).toBe(0);
    expect(r.result.candidates).toEqual([]);
    const reasons = Object.fromEntries(r.result.excluded.map((e) => [e.number, e.reason]));
    expect(reasons).toMatchObject({
      102: "dependency-unresolved",
      110: "claimed",
      105: "in-progress",
      103: "container",
      120: "claimed",
      121: "entry-unmet",
      130: "claimed",
      132: "in-progress",
      140: "entry-unmet",
      141: "dependency-unresolved",
    });
    expect(reasons[101]).toBeUndefined();
    expect(reasons[131]).toBeUndefined();
  });

  it.fails("CANDIDATE-U-RMNEXT-011: orphans are listed with a reason and never selected", async () => {
    const specs: IssueSpec[] = [
      spec(201, { stage: null, parent: null, priority: "priority:P0" }),
      spec(202, { stage: null, parent: 888, priority: "priority:P0" }),
      spec(203, { labels: [] }),
      spec(204, { labels: ["lane:claude", "lane:codex"] }),
      spec(205, { labels: ["lane:pack"] }),
      spec(207, { stage: null, parent: null, subIssueTotal: 1 }),
      spec(299, { priority: "priority:P3" }),
    ];
    const expected: Array<[number, string]> = [
      [201, "orphan:no-parent"],
      [202, "orphan:stage-unresolved"],
      [203, "orphan:no-lane"],
      [204, "orphan:lane-ambiguous"],
      [205, "orphan:no-lane"],
      [207, "orphan:no-parent"],
    ];
    for (const lane of ["claude", "codex"]) {
      const r = await run(makeInput(specs, { lane }));
      expect(r.result.orphans).toEqual(expected.map(([number, reason]) => ({ number, reason })));
      for (const [number, reason] of expected) {
        expect(r.result.candidates).not.toContain(number);
        expect(r.text.stderr).toContain(`warning: orphan #${number} ${reason}`);
        if (number !== 207) expect(reasonOf(r, number)).toBe(reason);
      }
      expect(reasonOf(r, 207)).toBe("container");
    }
    expect((await run(makeInput(specs))).result.selected?.number).toBe(299);
  });

  it.fails("CANDIDATE-U-RMNEXT-012: containers are never candidates; their leaf descendants are", async () => {
    const r = await run(
      makeInput([
        spec(900, { subIssueTotal: 2 }),
        spec(204, { priority: "priority:P1" }),
        spec(205, { subIssueTotal: 1 }),
        spec(206, { priority: "priority:P2", parent: 205 }),
      ]),
    );
    expect(reasonOf(r, 900)).toBe("container");
    expect(reasonOf(r, 205)).toBe("container");
    expect(r.result.selected?.number).toBe(204);
    expect(r.result.candidates).toEqual([204, 206]);
  });

  it.fails("CANDIDATE-U-RMNEXT-013: lane comes from the issue label, not the stage lane", async () => {
    const specs = [
      spec(210, { priority: "priority:P1" }),
      spec(211, { stage: "S03", priority: "priority:P0" }),
      spec(212, { labels: ["lane:codex"], priority: undefined }),
    ];
    const claude = await run(makeInput(specs, { lane: "claude" }));
    expect(claude.result.selected?.number).toBe(210);
    expect(claude.result.excluded).toContainEqual({ number: 211, reason: "other-lane" });
    expect(claude.result.excluded).toContainEqual({ number: 212, reason: "other-lane" });
    const codex = await run(makeInput(specs, { lane: "codex" }));
    expect(codex.result.selected?.number).toBe(211);
    expect(codex.result.candidates).toContain(212);
    expect(codex.result.excluded).toContainEqual({ number: 210, reason: "other-lane" });
  });

  it.fails("CANDIDATE-U-RMNEXT-014: priority labels are exact; none sorts last", async () => {
    const r = await run(
      makeInput([
        spec(1, { createdAt: "2026-11-01T00:00:00Z" }),
        spec(2, { createdAt: "2026-11-09T00:00:00Z", priority: ["priority:P0", "priority:P2"] }),
        spec(3, { createdAt: "2026-11-02T00:00:00Z", priority: "priority:P9" }),
        spec(4, { createdAt: "2026-11-03T00:00:00Z", priority: "Priority:P0" }),
        spec(5, { createdAt: "2026-11-08T00:00:00Z", priority: "priority:P3" }),
      ]),
    );
    expect(r.result.candidates).toEqual([2, 5, 1, 3, 4]);
    expect(r.result.selected?.priority).toBe("P0");
    const alone = await run(makeInput([spec(1)]));
    expect(alone.result.selected?.number).toBe(1);
    expect(alone.result.selected?.priority).toBe("none");
    const single: Array<[string | string[], string]> = [
      ["priority:P3", "P3"],
      [["priority:P0", "priority:P2"], "P0"],
      ["priority:P9", "none"],
      ["Priority:P0", "none"],
      ["priority:P1", "P1"],
    ];
    for (const [labels, priority] of single) {
      const one = await run(makeInput([spec(1, { priority: labels })]));
      expect(one.result.selected?.priority, JSON.stringify(labels)).toBe(priority);
    }
  });

  it.fails("CANDIDATE-U-RMNEXT-015: an unreadable createdAt is excluded, a date-only value is a candidate", async () => {
    const r = await run(
      makeInput([
        spec(1, { createdAt: "" }),
        spec(2, { createdAt: "2026-13-45" }),
        spec(3, { createdAt: "2026-11-01" }),
        spec(4, { createdAt: "2026-11-20T00:00:00Z" }),
      ]),
    );
    expect(reasonOf(r, 1)).toBe("created-invalid");
    expect(reasonOf(r, 2)).toBe("created-invalid");
    expect(r.result.candidates).toEqual([3, 4]);
  });

  it.fails("CANDIDATE-U-RMNEXT-017: stdout carries only the selection; warnings go to stderr", async () => {
    const r = await run(
      makeInput(
        [spec(102, { priority: "priority:P0" }), spec(201, { stage: null, parent: null })],
        {
          prs: [pr({ number: 301, body: "Refs #999" })],
        },
      ),
      {
        fetchedAt: "2026-11-30T23:00:00Z",
        stale: false,
        stalls: ["stall: #50 12d", "stall: #51 9d"],
      },
    );
    expect(lines(r.text.stdout)).toEqual([
      "next: #102 lane=claude stage=S01 priority=P0 created=2026-11-15T00:00:00Z candidates=1 decided-by=only-candidate runner-up=none",
    ]);
    expect(r.text.stderr).toContain("warning: orphan #201 orphan:no-parent");
    expect(r.text.stderr).toContain("warning: unplanned-pr #301");
    expect(r.text.stderr).toContain("stall: #50 12d");
    expect(r.text.stderr).toContain("stall: #51 9d");
    const parsed = JSON.parse(r.json.stdout);
    expect(Object.keys(parsed)).toContain("orphans");
    expect(parsed.orphans).toEqual([{ number: 201, reason: "orphan:no-parent" }]);
    expect(parsed.unplannedPrs).toEqual([301]);
    expect(parsed.stalls).toEqual(["stall: #50 12d", "stall: #51 9d"]);
  });

  it.fails("CANDIDATE-U-RMNEXT-018: decidedBy is the first key that differs between the top two", async () => {
    const only = await run(makeInput([spec(1)]));
    expect(only.result.selected?.decidedBy).toBe("only-candidate");
    expect(only.result.selected?.runnerUp).toBeNull();
    const byPriority = await run(
      makeInput([spec(1, { priority: "priority:P1" }), spec(2, { priority: "priority:P2" })]),
    );
    expect(byPriority.result.selected?.decidedBy).toBe("priority");
    const byCreated = await run(
      makeInput([
        spec(2, { priority: "priority:P1", createdAt: "2026-11-02T00:00:00Z" }),
        spec(1, { priority: "priority:P1", createdAt: "2026-11-01T00:00:00Z" }),
      ]),
    );
    expect(byCreated.result.selected?.decidedBy).toBe("createdAt");
    const byNumber = await run(
      makeInput([spec(2, { priority: "priority:P1" }), spec(1, { priority: "priority:P1" })]),
    );
    expect(byNumber.result.selected?.decidedBy).toBe("number");
    expect(byNumber.result.selected?.number).toBe(1);
    const three = await run(
      makeInput([
        spec(1, { priority: "priority:P1", createdAt: "2026-11-01T00:00:00Z" }),
        spec(2, { priority: "priority:P1", createdAt: "2026-11-02T00:00:00Z" }),
        spec(3, { priority: "priority:P2", createdAt: "2026-10-01T00:00:00Z" }),
      ]),
    );
    expect(three.result.selected?.decidedBy).toBe("createdAt");
    expect(three.result.selected?.runnerUp).toBe(2);
    expect(three.result.candidates).toEqual([1, 2, 3]);
  });

  it.fails("CANDIDATE-U-RMNEXT-019: every open issue is exactly one of candidate or excluded, over all fixtures", async () => {
    const orphanSpecs: IssueSpec[] = [
      spec(201, { stage: null, parent: null }),
      spec(202, { stage: null, parent: 888 }),
      spec(203, { labels: [] }),
      spec(204, { labels: ["lane:claude", "lane:codex"] }),
      spec(205, { labels: ["lane:pack"] }),
      spec(207, { stage: null, parent: null, subIssueTotal: 1 }),
      spec(299, { priority: "priority:P3" }),
    ];
    const inputs: RoadmapNextInput[] = [
      makeInput(baseSpecs()),
      makeInput([
        spec(160, { blockedBy: [{ number: 161, state: "OPEN" }] }),
        spec(161, { stage: "S03" }),
        spec(162),
      ]),
      makeInput([
        spec(160, { blockedBy: [{ number: 161, state: "CLOSED" }], blockedByComplete: false }),
        spec(161, { stage: "S03", state: "CLOSED" }),
      ]),
      makeInput([spec(170, { start: "claimed" })]),
      makeInput([
        spec(130, { start: "claimed" }),
        spec(132, { start: "in-progress" }),
        spec(131, { start: "absent" }),
        spec(133, { start: "unknown" }),
      ]),
      makeInput([spec(140, { stage: "S02" }), spec(141)]),
      makeInput(emptyQueueSpecs()),
      makeInput(orphanSpecs),
      makeInput(orphanSpecs, { lane: "codex" }),
      makeInput([
        spec(900, { subIssueTotal: 2 }),
        spec(204),
        spec(205, { subIssueTotal: 1 }),
        spec(206),
      ]),
      makeInput([spec(210), spec(211, { stage: "S03" }), spec(212, { labels: ["lane:codex"] })]),
      makeInput([
        spec(1, { createdAt: "" }),
        spec(2, { createdAt: "2026-13-45" }),
        spec(3, { createdAt: "2026-11-01" }),
      ]),
      makeInput([spec(206, { state: "CLOSED" }), spec(207)]),
      // 004 / 004b: PR を含む入力
      makeInput([spec(102), spec(103, { subIssueTotal: 1 })], {
        prs: [pr({ number: 301, body: "Refs #999" }), pr({ number: 302, body: "Refs #103" })],
      }),
      // 007: 同じ優先度の 3 件、番号だけの tie、時刻の表記違い
      makeInput([
        spec(103, { priority: "priority:P1", createdAt: "2026-11-20T00:00:00Z" }),
        spec(105, { priority: "priority:P1", createdAt: "2026-11-10T00:00:00Z" }),
        spec(110, { priority: "priority:P1", createdAt: "2026-11-01T00:00:00Z" }),
        spec(120, { priority: "priority:P1", createdAt: "2026-11-05T00:00:00Z" }),
        spec(121, { priority: "priority:P1", createdAt: "2026-11-05T00:00:00Z" }),
        spec(150, { priority: "priority:P1", createdAt: "2026-11-05T09:00:00+09:00" }),
        spec(151, { priority: "priority:P1", createdAt: "2026-11-05T00:30:00Z" }),
      ]),
      // 014: 優先度ラベルの全種類
      makeInput([
        spec(1),
        spec(2, { priority: ["priority:P0", "priority:P2"] }),
        spec(3, { priority: "priority:P9" }),
        spec(4, { priority: "Priority:P0" }),
        spec(5, { priority: "priority:P3" }),
      ]),
      // 018: 3 件で比較のキーが違う
      makeInput([
        spec(1, { priority: "priority:P1", createdAt: "2026-11-01T00:00:00Z" }),
        spec(2, { priority: "priority:P1", createdAt: "2026-11-02T00:00:00Z" }),
        spec(3, { priority: "priority:P2", createdAt: "2026-10-01T00:00:00Z" }),
      ]),
    ];
    for (const input of inputs) {
      const r = await run(input);
      const open = new Set(input.issues.filter((i) => i.state === "OPEN").map((i) => i.number));
      const closed = new Set(input.issues.filter((i) => i.state === "CLOSED").map((i) => i.number));
      const cands = r.result.candidates;
      const excluded = r.result.excluded.map((e) => e.number);
      const counts = new Map<number, number>();
      for (const n of [...cands, ...excluded]) counts.set(n, (counts.get(n) ?? 0) + 1);
      for (const n of open) expect(counts.get(n), `#${n} appears exactly once`).toBe(1);
      for (const n of counts.keys()) {
        expect(open.has(n), `#${n} is an open issue of the input`).toBe(true);
        expect(closed.has(n)).toBe(false);
      }
      expect(excluded).toEqual([...excluded].sort((a, b) => a - b));
      expect(new Set(excluded).size).toBe(excluded.length);
    }
  });
  it.fails("CANDIDATE-U-RMNEXT-022: stalls are printed as given, or one fixed line when unavailable", async () => {
    const specs = [spec(102, { priority: "priority:P0" })];
    const given = await run(makeInput(specs), {
      fetchedAt: "2026-11-30T23:00:00Z",
      stale: false,
      stalls: ["stall: #50 12d", "stall: #51 9d"],
    });
    expect(given.text.stderr).toEqual(["stall: #50 12d", "stall: #51 9d"]);
    const missing = await run(makeInput(specs), {
      fetchedAt: "2026-11-30T23:00:00Z",
      stale: false,
      stalls: null,
    });
    expect(missing.text.stderr).toEqual([STALLS_UNAVAILABLE_LINE]);
    expect(missing.result.stalls).toBeNull();
    expect(given.exit).toBe(0);
    expect(missing.exit).toBe(0);
    expect(missing.text.stdout).toBe(given.text.stdout);
  });

  it.fails("CANDIDATE-U-RMNEXT-023: stage membership comes from members and parent_issue, with the lexicographically first stage winning", async () => {
    const own = await run(
      makeInput([spec(910, { stage: null, parent: null })], {
        entryStatus: { S01: "met", S02: "met", S03: "met", S04: "unmet" },
      }),
    );
    expect(own.result.orphans).toEqual([]);
    expect(own.result.selected?.number).toBe(910);
    expect(own.result.selected?.stage).toBe("S02");
    const grandchild = await run(makeInput([spec(931, { parent: 930 })]));
    expect(grandchild.result.orphans).toEqual([]);
    expect(grandchild.result.selected?.stage).toBe("S01");
    const both = makeInput([spec(950, { alsoStages: ["S04"] })]);
    const reversedStages = {
      ...both,
      roadmap: { ...both.roadmap, stages: [...both.roadmap.stages].reverse() },
      members: reorder(both.members),
    };
    for (const input of [both, reversedStages]) {
      const r = await run(input);
      expect(r.result.selected?.stage).toBe("S01");
    }
    expect((await run(both)).result).toEqual((await run(reversedStages)).result);
  });
  it.fails("CANDIDATE-U-RMNEXT-025: --json schema and key order per outcome", async () => {
    const keys = [
      "schema_version",
      "outcome",
      "lane",
      "selected",
      "candidates",
      "excluded",
      "orphans",
      "unplannedPrs",
      "unplannedFail",
      "stalls",
      "source",
    ];
    const selected = await run(makeInput(baseSpecs()));
    expect(Object.keys(JSON.parse(selected.json.stdout))).toEqual(keys);
    expect(Object.keys(JSON.parse(selected.json.stdout).selected)).toEqual([
      "number",
      "stage",
      "priority",
      "createdAt",
      "candidateCount",
      "decidedBy",
      "runnerUp",
    ]);
    const none = await run(makeInput([spec(170, { start: "claimed" })]));
    const noneJson = JSON.parse(none.json.stdout);
    expect(Object.keys(noneJson)).toEqual(keys);
    expect(noneJson.outcome).toBe("none");
    expect(noneJson.selected).toBeNull();
    const m = await api();
    const unavailable: RoadmapNextResult = {
      schema_version: "roadmap-next.v1",
      outcome: "unavailable",
      lane: "claude",
      selected: null,
      candidates: [],
      excluded: [],
      orphans: [],
      unplannedPrs: [],
      unplannedFail: false,
      stalls: null,
      source: { fetchedAt: "", stale: true },
    };
    const parsed = JSON.parse(m.renderRoadmapNext(unavailable, "json").stdout);
    expect(Object.keys(parsed)).toEqual(keys);
    expect(parsed.selected).toBeNull();
    expect(parsed.candidates).toEqual([]);
    expect(parsed.stalls).toBeNull();
  });
});
