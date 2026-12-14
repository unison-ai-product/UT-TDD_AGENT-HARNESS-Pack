import { afterAll, describe, expect, it } from "vitest";
import { moduleLoadState } from "./support/human-free-acceptance-fixtures.ts";
import {
  cleanupFakeGh,
  type IssueSpec,
  makeInput,
  makeProject,
  NONE_LINE,
  NOW_MS,
  pr,
  reorder,
  runCli,
  runCliHelp,
} from "./support/roadmap-next-red-fixture.ts";
import {
  baseSpecs,
  CLI_PATH,
  INPUTS_PATH,
  lines,
  loadCli,
  loadInputs,
  loadNext,
  NEXT_PATH,
  reasonOf,
  run,
  spec,
} from "./support/roadmap-next-red-harness.ts";
import { removeTestTree } from "./support/temp-tree.ts";

afterAll(() => cleanupFakeGh());

describe("issue #2111 precondition: fixture と未実装の理由", () => {
  it("module は未実装 (absent)、または読み込める (loaded)。読めない状態の Red を許さない", async () => {
    expect(["absent", "loaded"]).toContain(await moduleLoadState(NEXT_PATH, loadNext));
    expect(["absent", "loaded"]).toContain(await moduleLoadState(INPUTS_PATH, loadInputs));
    expect(["absent", "loaded"]).toContain(await moduleLoadState(CLI_PATH, loadCli));
  });

  it("既定の fixture は L7 §2 の形 (S01 / S02 / S03、members、startStatus、entryStatus)", () => {
    const input = makeInput([spec(102, { priority: "priority:P0" }), spec(211, { stage: "S03" })]);
    expect(input.lane).toBe("claude");
    expect(input.nowMs).toBe(Date.parse("2026-12-01T00:00:00.000Z"));
    expect(input.roadmap.stages.map((s) => [s.id, s.parent_issue, s.lane])).toEqual([
      ["S01", 900, "claude"],
      ["S02", 910, "claude"],
      ["S03", 920, "codex"],
      ["S04", 930, "claude"],
    ]);
    expect(input.members).toEqual({ S01: [102], S02: [], S03: [211], S04: [] });
    expect(input.entryStatus).toEqual({ S01: "met", S02: "unmet", S03: "met", S04: "unmet" });
    expect(input.startStatus).toEqual({ 102: "free", 211: "free" });
    expect(input.issues[0]).toEqual({
      number: 102,
      state: "OPEN",
      createdAt: "2026-11-15T00:00:00Z",
      labels: ["lane:claude", "priority:P0"],
      parent: 900,
      subIssueTotal: 0,
      blockedBy: [],
      blockedByComplete: true,
    });
    expect(input.issues[1]?.labels).toEqual(["lane:codex"]);
    expect(pr({ number: 1 })).toEqual({
      number: 1,
      isDraft: false,
      labels: [],
      body: "Refs #102",
      closingIssues: [],
    });
  });

  it("reorder は key と配列の順だけを変える", () => {
    const input = makeInput(baseSpecs());
    const shuffled = reorder(input);
    expect(shuffled.issues.map((i) => i.number)).toEqual([102, 101]);
    expect(Object.keys(shuffled)).toEqual([...Object.keys(input)].reverse());
    expect(reorder(shuffled)).toEqual(input);
  });

  it("CLI は fixture の環境 (fake の gh だけの PATH、logger) で正常に起動し、正本の無い project で選定の行を出さない", () => {
    const { dir, ghLog } = makeProject();
    try {
      const help = runCliHelp(dir, ghLog);
      expect(help.error).toBeUndefined();
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("Usage");
      expect(help.stderr).not.toMatch(
        /ERR_MODULE_NOT_FOUND|Cannot find (module|package)|SyntaxError/,
      );
      expect(help.ghCalls).toEqual([]);
      const out = runCli(dir, ghLog, ["--lane", "claude"]);
      expect(out.stdout).not.toContain("next:");
      expect(out.stdout).not.toBe(`${NONE_LINE}\n`);
      expect(out.stderr).not.toMatch(
        /ERR_MODULE_NOT_FOUND|Cannot find (module|package)|SyntaxError/,
      );
    } finally {
      removeTestTree(dir);
    }
  });
});

describe("issue #2111 Red: roadmap next 純粋関数 (FR-082 / AC-098 a〜j)", () => {
  it("CANDIDATE-U-RMNEXT-001 (AC-098 a): same input gives the same result and the same bytes", async () => {
    const input = makeInput(baseSpecs());
    const first = await run(input);
    const second = await run(input);
    const shuffled = await run(reorder(input));
    expect(lines(first.text.stdout)).toEqual([
      "next: #102 lane=claude stage=S01 priority=P0 created=2026-11-20T00:00:00Z candidates=2 decided-by=priority runner-up=#101",
    ]);
    expect(second.text).toEqual(first.text);
    expect(shuffled.text).toEqual(first.text);
    expect(second.json.stdout).toBe(first.json.stdout);
    expect(shuffled.json.stdout).toBe(first.json.stdout);
    expect(first.result).toEqual(second.result);
    expect(shuffled.result).toEqual(first.result);
    expect(JSON.parse(first.json.stdout).schema_version).toBe("roadmap-next.v1");
  });

  it("CANDIDATE-U-RMNEXT-002 (AC-098 b): an issue blocked by an open issue is not selected", async () => {
    const r = await run(
      makeInput([
        spec(160, {
          priority: "priority:P0",
          createdAt: "2026-11-01T00:00:00Z",
          blockedBy: [{ number: 161, state: "OPEN" }],
        }),
        spec(161, { stage: "S03" }),
        spec(162, { priority: "priority:P2", createdAt: "2026-11-10T00:00:00Z" }),
      ]),
    );
    expect(r.result.selected?.number).toBe(162);
    expect(r.result.excluded).toContainEqual({ number: 160, reason: "dependency-unresolved" });
    expect(r.result.candidates).toEqual([162]);
  });

  it("CANDIDATE-U-RMNEXT-002b (AC-098 b): a resolved dependency is not excluded; one open of many still excludes", async () => {
    const closed = await run(
      makeInput([
        spec(160, {
          priority: "priority:P0",
          createdAt: "2026-11-01T00:00:00Z",
          blockedBy: [{ number: 161, state: "CLOSED" }],
        }),
        spec(161, { stage: "S03", state: "CLOSED" }),
        spec(162, { priority: "priority:P2", createdAt: "2026-11-10T00:00:00Z" }),
      ]),
    );
    expect(closed.result.selected?.number).toBe(160);
    expect(reasonOf(closed, 160)).toBeUndefined();
    const mixed = await run(
      makeInput([
        spec(160, {
          priority: "priority:P0",
          blockedBy: [
            { number: 161, state: "CLOSED" },
            { number: 163, state: "OPEN" },
          ],
        }),
        spec(161, { stage: "S03", state: "CLOSED" }),
        spec(163, { stage: "S03" }),
        spec(162, { priority: "priority:P2" }),
      ]),
    );
    expect(reasonOf(mixed, 160)).toBe("dependency-unresolved");
    expect(mixed.result.selected?.number).toBe(162);
  });

  it("CANDIDATE-U-RMNEXT-002c (AC-098 b): an incomplete blockedBy page is treated as unresolved", async () => {
    const build = (complete: boolean) =>
      makeInput([
        spec(160, {
          priority: "priority:P0",
          createdAt: "2026-11-01T00:00:00Z",
          blockedBy: [{ number: 161, state: "CLOSED" }],
          blockedByComplete: complete,
        }),
        spec(161, { stage: "S03", state: "CLOSED" }),
        spec(162, { priority: "priority:P2", createdAt: "2026-11-10T00:00:00Z" }),
      ]);
    const incomplete = await run(build(false));
    expect(incomplete.result.selected?.number).toBe(162);
    expect(incomplete.result.excluded).toContainEqual({
      number: 160,
      reason: "dependency-unresolved",
    });
    expect((await run(build(true))).result.selected?.number).toBe(160);
  });

  it("CANDIDATE-U-RMNEXT-003 (AC-098 c): no ready work prints one fixed line and exits 0", async () => {
    const r = await run(makeInput([spec(170, { start: "claimed" })]));
    expect(r.result.outcome).toBe("none");
    expect(lines(r.text.stdout)).toEqual([NONE_LINE]);
    expect(r.exit).toBe(0);
    expect(r.result.selected).toBeNull();
  });

  it("CANDIDATE-U-RMNEXT-004 (AC-098 d): a PR without a stage-linked issue warns, then fails after the period", async () => {
    const prs = [pr({ number: 301, body: "Refs #999" }), pr({ number: 302, body: "Refs #102" })];
    const cases: Array<[string | null, number, "warning" | "fail", number]> = [
      ["2026-12-15T00:00:00Z", NOW_MS, "warning", 0],
      ["2026-12-15T00:00:00Z", Date.parse("2026-12-15T00:00:00.000Z"), "fail", 1],
      ["2026-12-15T00:00:00Z", Date.parse("2026-12-14T23:59:59.999Z"), "warning", 0],
      [null, Date.parse("2027-01-01T00:00:00Z"), "warning", 0],
    ];
    for (const [failAfter, nowMs, kind, exit] of cases) {
      const r = await run(
        makeInput([spec(102, { priority: "priority:P0" })], {
          prs,
          unplannedPrFailAfter: failAfter,
          nowMs,
        }),
      );
      expect(r.result.unplannedPrs).toEqual([301]);
      expect(r.text.stderr).toContain(`${kind}: unplanned-pr #301`);
      expect(r.text.stderr.join("\n")).not.toContain("#302");
      expect(r.exit).toBe(exit);
    }
  });

  it("CANDIDATE-U-RMNEXT-004b (AC-098 d): body parsing, exempt labels, draft, closed and missing references", async () => {
    const specs = [
      spec(102, { priority: "priority:P0" }),
      spec(103, { subIssueTotal: 1 }),
      spec(104, { state: "CLOSED" }),
    ];
    const table: Array<[string, Parameters<typeof pr>[0], boolean]> = [
      ["a Closes", { number: 400, body: "Closes #102" }, false],
      ["b closingIssues", { number: 401, body: "", closingIssues: [102] }, false],
      ["c multiple", { number: 402, body: "Refs #999 #102" }, false],
      ["d quote and fence", { number: 403, body: "> Refs #102\n```\nRefs #102\n```" }, true],
      ["e exempt label", { number: 404, body: "", labels: ["dependencies"] }, false],
      ["f draft", { number: 405, body: "", isDraft: true }, true],
      ["g container", { number: 406, body: "Refs #103" }, false],
      ["h closed", { number: 407, body: "Refs #104" }, false],
      ["i missing", { number: 408, body: "Refs #999" }, true],
    ];
    for (const [name, prSpec, unplanned] of table) {
      const r = await run(makeInput(specs, { prs: [pr(prSpec)] }));
      expect(r.result.unplannedPrs, name).toEqual(unplanned ? [prSpec.number] : []);
      expect(
        r.text.stderr.some((l) => l.startsWith("warning: unplanned-pr")),
        name,
      ).toBe(unplanned);
    }
  });

  it("CANDIDATE-U-RMNEXT-006 (AC-098 f): priority is the first key", async () => {
    const r = await run(makeInput(baseSpecs()));
    expect(r.result.selected?.number).toBe(102);
    expect(r.result.selected?.decidedBy).toBe("priority");
    expect(r.result.candidates).toEqual([102, 101]);
  });

  it("CANDIDATE-U-RMNEXT-007 (AC-098 g): oldest first, number last, createdAt compared as time", async () => {
    const one = await run(
      makeInput([
        spec(103, { priority: "priority:P1", createdAt: "2026-11-20T00:00:00Z" }),
        spec(105, { priority: "priority:P1", createdAt: "2026-11-10T00:00:00Z" }),
        spec(110, { priority: "priority:P1", createdAt: "2026-11-01T00:00:00Z" }),
      ]),
    );
    expect(one.result.selected?.number).toBe(110);
    expect(one.result.selected?.decidedBy).toBe("createdAt");
    expect(one.result.candidates).toEqual([110, 105, 103]);
    const tie = await run(
      makeInput([
        spec(121, { priority: "priority:P1", createdAt: "2026-11-05T00:00:00Z" }),
        spec(120, { priority: "priority:P1", createdAt: "2026-11-05T00:00:00Z" }),
      ]),
    );
    expect(tie.result.selected?.number).toBe(120);
    expect(tie.result.selected?.decidedBy).toBe("number");
    expect(tie.result.selected?.runnerUp).toBe(121);
    const offset = await run(
      makeInput([
        spec(151, { priority: "priority:P1", createdAt: "2026-11-05T00:30:00Z" }),
        spec(150, { priority: "priority:P1", createdAt: "2026-11-05T09:00:00+09:00" }),
      ]),
    );
    expect(offset.result.selected?.number).toBe(150);
    expect(offset.result.selected?.decidedBy).toBe("createdAt");
  });

  it("CANDIDATE-U-RMNEXT-008 (AC-098 h): claimed, in-progress and unknown starts are excluded", async () => {
    const base = (start131: IssueSpec["start"]): IssueSpec[] => [
      spec(130, { priority: "priority:P0", createdAt: "2026-11-01T00:00:00Z", start: "claimed" }),
      spec(132, {
        priority: "priority:P0",
        createdAt: "2026-11-02T00:00:00Z",
        start: "in-progress",
      }),
      spec(131, { priority: "priority:P1", createdAt: "2026-11-05T00:00:00Z", start: start131 }),
    ];
    const free = await run(makeInput(base("free")));
    expect(free.result.selected?.number).toBe(131);
    expect(free.result.candidates).toEqual([131]);
    expect(free.result.excluded).toContainEqual({ number: 130, reason: "claimed" });
    expect(free.result.excluded).toContainEqual({ number: 132, reason: "in-progress" });
    for (const start of ["absent", "unknown"] as const) {
      const r = await run(makeInput(base(start)));
      expect(r.result.outcome).toBe("none");
      expect(reasonOf(r, 131)).toBe("start-unknown");
    }
  });

  it("CANDIDATE-U-RMNEXT-009 (AC-098 i): an unmet or unknown entry condition excludes the issue", async () => {
    const specs = [
      spec(140, { stage: "S02", priority: "priority:P0", createdAt: "2026-11-01T00:00:00Z" }),
      spec(141, { priority: "priority:P2", createdAt: "2026-11-10T00:00:00Z" }),
    ];
    const unmet = await run(makeInput(specs));
    expect(unmet.result.selected?.number).toBe(141);
    expect(unmet.result.excluded).toContainEqual({ number: 140, reason: "entry-unmet" });
    const unknown = await run(
      makeInput(specs, { entryStatus: { S01: "met", S02: "unknown", S03: "met" } }),
    );
    expect(reasonOf(unknown, 140)).toBe("entry-unknown");
    const missing = await run(makeInput(specs, { entryStatus: { S01: "met", S03: "met" } }));
    expect(reasonOf(missing, 140)).toBe("entry-unknown");
    const met = await run(
      makeInput(specs, { entryStatus: { S01: "met", S02: "met", S03: "met" } }),
    );
    expect(met.result.selected?.number).toBe(140);
  });

  it("CANDIDATE-U-RMNEXT-009b (AC-046 b): an issue with the draft label is excluded until a person removes it", async () => {
    const drafted = await run(
      makeInput([
        spec(150, {
          priority: "priority:P0",
          createdAt: "2026-11-01T00:00:00Z",
          labels: ["lane:claude", "priority:P0", "draft"],
        }),
        spec(151, { priority: "priority:P2", createdAt: "2026-11-10T00:00:00Z" }),
      ]),
    );
    expect(drafted.result.outcome).toBe("selected");
    expect(drafted.result.selected?.number).toBe(151);
    expect(drafted.result.candidates).toEqual([151]);
    expect(drafted.result.excluded).toContainEqual({ number: 150, reason: "draft" });
    const approved = await run(
      makeInput([
        spec(150, {
          priority: "priority:P0",
          createdAt: "2026-11-01T00:00:00Z",
          labels: ["lane:claude", "priority:P0"],
        }),
        spec(151, { priority: "priority:P2", createdAt: "2026-11-10T00:00:00Z" }),
      ]),
    );
    expect(approved.result.selected?.number).toBe(150);
    expect(approved.result.candidates).toEqual([150, 151]);
  });

  it("CANDIDATE-U-RMNEXT-009c (AC-046 b): draft-ready is not the draft label, so a P0 issue with it is selected", async () => {
    const ready = await run(
      makeInput([
        spec(160, {
          priority: "priority:P0",
          createdAt: "2026-11-01T00:00:00Z",
          labels: ["lane:claude", "priority:P0", "draft-ready"],
        }),
      ]),
    );
    expect(ready.result.outcome).toBe("selected");
    expect(ready.result.selected?.number).toBe(160);
    expect(ready.result.candidates).toEqual([160]);
    expect(reasonOf(ready, 160)).toBeUndefined();
  });

  it("CANDIDATE-U-RMNEXT-009d (AC-046 b, 順 7 と 8): draft with another lane is excluded as other-lane", async () => {
    const mixed = await run(
      makeInput([
        spec(170, {
          priority: "priority:P0",
          createdAt: "2026-11-01T00:00:00Z",
          labels: ["lane:codex", "priority:P0", "draft"],
        }),
        spec(171, { priority: "priority:P2", createdAt: "2026-11-10T00:00:00Z" }),
      ]),
    );
    expect(mixed.result.selected?.number).toBe(171);
    expect(mixed.result.candidates).toEqual([171]);
    expect(mixed.result.excluded).toContainEqual({ number: 170, reason: "other-lane" });
  });

  it("CANDIDATE-U-RMNEXT-009e (AC-046 b, 順 8 と 9): draft with an OPEN dependency is excluded as draft", async () => {
    const blocked = await run(
      makeInput([
        spec(180, {
          priority: "priority:P0",
          createdAt: "2026-11-01T00:00:00Z",
          labels: ["lane:claude", "priority:P0", "draft"],
          blockedBy: [{ number: 181, state: "OPEN" }],
        }),
        spec(182, { priority: "priority:P2", createdAt: "2026-11-10T00:00:00Z" }),
      ]),
    );
    expect(blocked.result.selected?.number).toBe(182);
    expect(blocked.result.candidates).toEqual([182]);
    expect(blocked.result.excluded).toContainEqual({ number: 180, reason: "draft" });
  });
});
