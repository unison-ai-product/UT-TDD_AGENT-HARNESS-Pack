/**
 * issue #2097: FR-005 の二重着手の検査 `deriveStartStatus` と、既定の取得経路への接続
 * (L6 `roadmap-next.md` §8.3 / §8.4、L7 `CANDIDATE-U-RMNEXT-032` / `027`)。
 * 期待値は L7 の表を literal で書き、実装の定数から組み立てない。
 */
import { describe, expect, it } from "vitest";
import type { IssueSnapshot, PrSnapshot } from "../src/roadmap/next.ts";
import { deriveStartStatus, loadRoadmapNext } from "../src/roadmap/next-inputs.ts";
import { type FakeRepo, NOW, ports, STAGE_PARENTS } from "./support/roadmap-next-inputs-fake.ts";
import { makeProject, writeProjectFile } from "./support/roadmap-next-red-fixture.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const issue = (number: number): IssueSnapshot => ({
  number,
  state: "OPEN",
  createdAt: "2026-11-15T00:00:00Z",
  labels: [],
  parent: null,
  subIssueTotal: 0,
  blockedBy: [],
  blockedByComplete: true,
});
const pr = (number: number, over: Partial<PrSnapshot>): PrSnapshot => ({
  number,
  isDraft: false,
  labels: [],
  body: "",
  closingIssues: [],
  ...over,
});

describe("CANDIDATE-U-RMNEXT-032: deriveStartStatus (L6 §8.3)", () => {
  const open = [1, 2, 3, 4, 5, 6, 7, 8].map(issue);
  const assignees: Record<number, string[]> = {
    1: ["bot"],
    2: [],
    3: [],
    4: [],
    5: [],
    7: ["bot"],
    8: [],
  };
  const prs = [
    pr(20, { closingIssues: [2] }),
    pr(21, { body: "Refs #3\n" }),
    pr(22, { body: "```\nRefs #4\n```\n" }),
    pr(23, { body: "Refs #7\n" }),
    pr(24, { isDraft: true, labels: ["dependencies"], body: "Refs #8\n" }),
  ];
  const expected = {
    1: "claimed",
    2: "in-progress",
    3: "in-progress",
    4: "free",
    5: "free",
    6: "unknown",
    7: "claimed",
    8: "in-progress",
  };
  it("claimed > in-progress > free、assignee を取れないものは unknown", () => {
    expect(deriveStartStatus({ open, assignees, prs })).toEqual(expected);
  });
  it("prs と open の順に依らない", () => {
    expect(
      deriveStartStatus({ open: [...open].reverse(), assignees, prs: [...prs].reverse() }),
    ).toEqual(expected);
  });
});

describe("CANDIDATE-U-RMNEXT-027: 既定の取得経路が実の startStatus を返す (L6 §8.3 / §8.4)", () => {
  const lane = ["lane:claude"];
  const repoOf = (over: Partial<FakeRepo> = {}): FakeRepo => ({
    issues: [
      ...STAGE_PARENTS,
      { number: 130, parent: 900, labels: [...lane, "priority:P0"], assignees: ["bot"] },
      { number: 131, parent: 900, labels: [...lane, "priority:P1"], assignees: [] },
      { number: 132, parent: 900, labels: [...lane, "priority:P0"], assignees: [] },
    ],
    prs: [{ number: 310, body: "Refs #132\n" }],
    ...over,
  });
  async function run(repo: FakeRepo) {
    const ctx = makeProject();
    try {
      writeProjectFile(ctx.dir, "package.json", "{}\n");
      const calls: { query: string; timeoutMs: number }[] = [];
      // startCheck を渡さない (既定の実の導出を使う)
      const p = ports(ctx.dir, repo, calls, { startCheck: undefined });
      const result = await loadRoadmapNext(p, { lane: "claude", nowMs: NOW });
      return { result, calls };
    } finally {
      removeTestTree(ctx.dir);
    }
  }
  it("基本: #130 claimed、#132 in-progress、#131 free で #131 を選ぶ", async () => {
    const { result, calls } = await run(repoOf());
    expect(result.selected?.number).toBe(131);
    expect(result.excluded).toEqual(
      expect.arrayContaining([
        { number: 130, reason: "claimed" },
        { number: 132, reason: "in-progress" },
      ]),
    );
    expect(calls.some((c) => c.query.includes("assignees(first:1)"))).toBe(true);
  });
  it("(a) assignees の field が無い #131 は unknown で選ばない", async () => {
    const repo = repoOf();
    const target = repo.issues.find((i) => i.number === 131);
    if (target) delete target.assignees;
    const { result } = await run(repo);
    expect(result.selected).toBeNull();
    expect(result.excluded).toEqual(
      expect.arrayContaining([{ number: 131, reason: "start-unknown" }]),
    );
  });
  it("(b) draft の PR が #131 を Refs していれば in-progress", async () => {
    const repo = repoOf({
      prs: [
        { number: 310, body: "Refs #132\n" },
        { number: 311, isDraft: true, body: "Refs #131\n" },
      ],
    });
    const { result } = await run(repo);
    expect(result.selected).toBeNull();
    expect(result.excluded).toEqual(
      expect.arrayContaining([{ number: 131, reason: "in-progress" }]),
    );
  });
  it("(c) assignee と PR の両方がある #130 は claimed", async () => {
    const { result } = await run(
      repoOf({ prs: [{ number: 310, body: "Refs #132\nRefs #130\n" }] }),
    );
    expect(result.excluded).toEqual(expect.arrayContaining([{ number: 130, reason: "claimed" }]));
  });
});
