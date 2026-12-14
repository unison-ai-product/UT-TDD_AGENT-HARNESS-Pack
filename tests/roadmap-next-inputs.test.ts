/**
 * issue #2125 Green: roadmap next の取得の層 (`src/roadmap/next-inputs.ts`、L6 `roadmap-next.md` §8)。
 *
 * L7 `L7-roadmap-next-test-design.md` の 005 (cache の再生と黒箱) と 024 を、L6 §8.1 の snapshot の形と
 * §8.2 の入口 (`loadRoadmapNext` / `createRoadmapNextPorts`、fake の gh は `options.graphql`) で判定する。
 * snapshot の期待は実装の定数から組み立てず literal で書く。031 / 028 / 029 (実 command) は
 * tests/roadmap-next-inputs-ports.test.ts。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { renderRoadmapNext } from "../src/roadmap/next.ts";
import { loadRoadmapNext } from "../src/roadmap/next-inputs.ts";
import {
  baseSpecs,
  cliRoadmap,
  type FakeRepo,
  FETCHED_AT,
  NOW,
  ports,
  SELECTED_102,
  STAGE_PARENTS,
  STALE_LINE,
  START_UNBOUND,
  snapshotText,
  withProject,
} from "./support/roadmap-next-inputs-fake.ts";
import {
  cleanupFakeGh,
  makeInput,
  makeProject,
  NONE_LINE,
  pr,
  ROADMAP_PATH,
  roadmapJson,
  runCli,
  SNAPSHOT_PATH,
  UNAVAILABLE_LINE,
  writeProjectFile,
} from "./support/roadmap-next-red-fixture.ts";
import { lines, spec } from "./support/roadmap-next-red-harness.ts";
import { removeTestTree } from "./support/temp-tree.ts";

afterAll(() => cleanupFakeGh());

describe("issue #2125 Green: roadmap next 黒箱 (実 CLI、fake の gh は常に失敗する)", () => {
  it("CANDIDATE-U-RMNEXT-005 (AC-098 e、cache の再生): a valid snapshot is re-selected with the current lane, stale, exit 0", () => {
    const base = roadmapJson(cliRoadmap());
    const cached = makeInput(baseSpecs(), { roadmap: cliRoadmap() });
    // (1) cache あり、取得は失敗 → cache の入力で #102、stale の行、exit 0
    withProject({ [ROADMAP_PATH]: base, [SNAPSHOT_PATH]: snapshotText(cached) }, (ctx) => {
      const out = runCli(ctx.dir, ctx.ghLog, ["--lane", "claude"]);
      expect(lines(out.stdout)).toEqual([SELECTED_102, STALE_LINE]);
      expect(out.status).toBe(0);
      expect(out.ghCalls.length).toBeGreaterThan(0);
      expect(out.stderr).toContain(START_UNBOUND);
    });
    // (5) 期間の後の予定外の PR があっても stale なので警告だけ、exit 0
    const unplanned = makeInput(baseSpecs(), {
      roadmap: cliRoadmap(),
      prs: [pr({ number: 301, body: "Refs #999" })],
      unplannedPrFailAfter: "2026-11-01T00:00:00Z",
    });
    withProject({ [ROADMAP_PATH]: base, [SNAPSHOT_PATH]: snapshotText(unplanned) }, (ctx) => {
      const out = runCli(ctx.dir, ctx.ghLog, ["--lane", "claude"]);
      expect(lines(out.stdout)).toEqual([SELECTED_102, STALE_LINE]);
      expect(out.stderr).toContain("warning: unplanned-pr #301");
      expect(out.stderr).not.toContain("fail: unplanned-pr");
      expect(out.status).toBe(0);
    });
    // (6) 現行の正本で S01 の parent_issue が 905 に変わっても、cache 内の roadmap と members で #102
    const moved = cliRoadmap();
    if (moved.stages[0]) moved.stages[0].parent_issue = 905;
    withProject(
      { [ROADMAP_PATH]: roadmapJson(moved), [SNAPSHOT_PATH]: snapshotText(cached) },
      (ctx) => {
        const out = runCli(ctx.dir, ctx.ghLog, ["--lane", "claude"]);
        expect(lines(out.stdout)).toEqual([SELECTED_102, STALE_LINE]);
        expect(out.status).toBe(0);
      },
    );
    // (7) schema_version の不一致は cache なし → unavailable、exit 0
    withProject(
      {
        [ROADMAP_PATH]: base,
        [SNAPSHOT_PATH]: snapshotText(cached, { schema_version: "roadmap-snapshot.v0" }),
      },
      (ctx) => {
        const out = runCli(ctx.dir, ctx.ghLog, ["--lane", "claude"]);
        expect(lines(out.stdout)).toEqual([UNAVAILABLE_LINE]);
        expect(out.stdout).not.toContain(NONE_LINE);
        expect(out.status).toBe(0);
      },
    );
    // (8) 1 つの cache を lane = codex で再生 → S03 の #211 (claude の候補を出さない)
    const withCodex = makeInput(
      [...baseSpecs(), spec(211, { stage: "S03", priority: "priority:P0" })],
      {
        roadmap: cliRoadmap(),
      },
    );
    withProject({ [ROADMAP_PATH]: base, [SNAPSHOT_PATH]: snapshotText(withCodex) }, (ctx) => {
      const out = runCli(ctx.dir, ctx.ghLog, ["--lane", "codex"]);
      expect(lines(out.stdout)[0]).toMatch(/^next: #211 lane=codex stage=S03 priority=P0 /);
      expect(lines(out.stdout)[1]).toBe(STALE_LINE);
      expect(out.status).toBe(0);
    });
    // 実 CLI を 5 回起動する (1 回あたり数秒)。既定の 30 秒では足りない。
  }, 180_000);
});

describe("issue #2125 Green: 取得の層 (fake の GraphQL を options.graphql で注入)", () => {
  it("CANDIDATE-U-RMNEXT-005 (2)(4): a timeout or a failure mid-paging uses the cache, not the partial result", async () => {
    const cached = makeInput(baseSpecs(), { roadmap: cliRoadmap() });
    const repo: FakeRepo = {
      issues: [
        ...STAGE_PARENTS,
        { number: 150, parent: 900, labels: ["lane:claude", "priority:P0"] },
      ],
      pageSize: 2,
      failAt: 2,
    };
    const ctx = makeProject();
    try {
      writeProjectFile(ctx.dir, SNAPSHOT_PATH, snapshotText(cached));
      // (4) 2 ページ目で失敗: 1 ページ目の結果を使わず、cache の #102
      const r4 = await loadRoadmapNext(ports(ctx.dir, repo, []), { lane: "claude", nowMs: NOW });
      expect(r4.selected?.number).toBe(102);
      expect(r4.source).toEqual({ fetchedAt: FETCHED_AT, stale: true });
      // (2) 10 秒の予算を使い切る (呼び出しごとに 6 秒進む時計)
      let t = NOW;
      const calls: { query: string; timeoutMs: number }[] = [];
      const slow = ports(ctx.dir, { issues: repo.issues, pageSize: 2 }, calls, {
        clock: () => {
          const now = t;
          t += 6_000;
          return now;
        },
      });
      const r2 = await loadRoadmapNext(slow, { lane: "claude", nowMs: NOW });
      expect(r2.selected?.number).toBe(102);
      expect(r2.source.stale).toBe(true);
      for (const call of calls) expect(call.timeoutMs).toBeLessThanOrEqual(10_000);
      // cache が無ければ unavailable (空の結果にしない)
      removeTestTree(join(ctx.dir, ".ut-tdd"));
      const r3 = await loadRoadmapNext(ports(ctx.dir, repo, []), { lane: "claude", nowMs: NOW });
      expect(r3.outcome).toBe("unavailable");
      expect(lines(renderRoadmapNext(r3, "text").stdout)).toEqual([UNAVAILABLE_LINE]);
      // 未来の fetchedAt の cache は無いものとして扱う
      writeProjectFile(
        ctx.dir,
        SNAPSHOT_PATH,
        snapshotText(cached, { fetchedAt: "2026-12-02T00:00:00Z" }),
      );
      const future = await loadRoadmapNext(ports(ctx.dir, repo, []), {
        lane: "claude",
        nowMs: NOW,
      });
      expect(future.outcome).toBe("unavailable");
    } finally {
      removeTestTree(ctx.dir);
    }
  });

  it("CANDIDATE-U-RMNEXT-024: snapshot is written atomically from the input, blockedBy paging, 10 second budget", async () => {
    const repo: FakeRepo = {
      issues: [
        ...STAGE_PARENTS,
        {
          number: 160,
          parent: 900,
          labels: ["lane:claude", "priority:P0"],
          createdAt: "2026-11-01T00:00:00Z",
          blockedBy: Array.from({ length: 50 }, (_, k) => ({
            number: 1000 + k,
            state: "CLOSED" as const,
          })),
          blockedByMore: true,
        },
        {
          number: 162,
          parent: 900,
          labels: ["lane:claude", "priority:P2"],
          createdAt: "2026-11-10T00:00:00Z",
        },
      ],
    };
    const ctx = makeProject();
    try {
      writeProjectFile(ctx.dir, SNAPSHOT_PATH, "old content that must be replaced whole\n");
      const result = await loadRoadmapNext(ports(ctx.dir, repo, []), {
        lane: "claude",
        nowMs: NOW,
      });
      // (2) 51 件目以降が未取得の依存は未解消
      expect(result.selected?.number).toBe(162);
      expect(result.excluded).toContainEqual({ number: 160, reason: "dependency-unresolved" });
      expect(result.source).toEqual({ fetchedAt: "2026-12-01T00:00:00.000Z", stale: false });
      // (1) 保存は入力 (出力ではない) と fetchedAt。書きかけの一時 file を残さない
      const stateDir = join(ctx.dir, ".ut-tdd", "state");
      expect(readdirSync(stateDir)).toEqual(["roadmap-snapshot.json"]);
      const saved = JSON.parse(readFileSync(join(stateDir, "roadmap-snapshot.json"), "utf8"));
      expect(Object.keys(saved)).toEqual(["schema_version", "fetchedAt", "input", "stalls"]);
      expect(saved.schema_version).toBe("roadmap-snapshot.v1");
      expect(saved.fetchedAt).toBe("2026-12-01T00:00:00.000Z");
      expect(Object.keys(saved.input)).toEqual([
        "issues",
        "roadmap",
        "members",
        "entryStatus",
        "startStatus",
        "prs",
        "unplannedPrFailAfter",
        "exemptLabels",
      ]);
      expect(saved).not.toHaveProperty("candidates");
      expect(saved.input).not.toHaveProperty("lane");
      expect(saved.input).not.toHaveProperty("nowMs");
      const i160 = saved.input.issues.find((i: { number: number }) => i.number === 160);
      expect(i160.blockedByComplete).toBe(false);
      // 保存した snapshot だけで、同じ選定が再生される
      const replay = await loadRoadmapNext(ports(ctx.dir, { issues: [], failAt: 1 }, []), {
        lane: "claude",
        nowMs: NOW,
      });
      expect(replay.selected?.number).toBe(162);
      expect(replay.source).toEqual({ fetchedAt: "2026-12-01T00:00:00.000Z", stale: true });
      // (3) 10 秒を超えたら失敗 (cache の経路)。各呼び出しの timeout は残りの予算
      let t = NOW;
      const calls: { query: string; timeoutMs: number }[] = [];
      const slow = await loadRoadmapNext(
        ports(ctx.dir, repo, calls, {
          clock: () => {
            const now = t;
            t += 4_000;
            return now;
          },
        }),
        { lane: "claude", nowMs: NOW },
      );
      expect(slow.source.stale).toBe(true);
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) expect(call.timeoutMs).toBeLessThanOrEqual(10_000);
      expect(existsSync(join(stateDir, "roadmap-snapshot.json"))).toBe(true);
    } finally {
      removeTestTree(ctx.dir);
    }
  });
});
