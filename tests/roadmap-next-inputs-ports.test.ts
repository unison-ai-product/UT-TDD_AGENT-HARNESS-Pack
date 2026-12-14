/**
 * issue #2125 Green: 取得の層の接続 (L6 `roadmap-next.md` §8.2 の 2・3・5)。
 * L7 の 031 (`deriveStageMembers` と孤児の取得元)、028 (実の `formatStallLines`)、029 の実 command。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectStalls, formatStallLines } from "../src/handover/stall-detection.ts";
import type { StallLoadPorts } from "../src/handover/stall-load.ts";
import { evaluateStageEntry, renderRoadmapNext } from "../src/roadmap/next.ts";
import { createEntryCommandRunner, loadRoadmapNext } from "../src/roadmap/next-inputs.ts";
import { deriveStageMembers } from "../src/roadmap/remote.ts";
import {
  baseSpecs,
  cliRoadmap,
  type FakeRepo,
  FETCHED_AT,
  NOW,
  ports,
  STAGE_PARENTS,
  snapshotText,
} from "./support/roadmap-next-inputs-fake.ts";
import {
  makeInput,
  makeProject,
  SNAPSHOT_PATH,
  writeProjectFile,
} from "./support/roadmap-next-red-fixture.ts";
import { NOW as STALL_NOW } from "./support/stall-detection-fixture.ts";
import { allKinds } from "./support/stall-detection-scenarios.ts";
import { removeTestTree } from "./support/temp-tree.ts";

describe("issue #2125 Green: 取得の層の接続 (deriveStageMembers・FR-083・入口の command)", () => {
  it("CANDIDATE-U-RMNEXT-031: orphans come from all open issues; members come from deriveStageMembers", async () => {
    const repo: FakeRepo = {
      issues: [
        ...STAGE_PARENTS,
        { number: 301, parent: 900, labels: ["lane:claude"] },
        { number: 302, parent: null, labels: ["lane:claude"] },
        { number: 303, parent: 888, labels: ["lane:claude"] },
      ],
    };
    const calls: { query: string; timeoutMs: number }[] = [];
    const derived: unknown[] = [];
    const ctx = makeProject();
    try {
      const result = await loadRoadmapNext(
        ports(ctx.dir, repo, calls, {
          derive: async (roadmap, source) => {
            const out = await deriveStageMembers(roadmap, source);
            derived.push(out);
            return out;
          },
        }),
        { lane: "claude", nowMs: NOW },
      );
      expect(derived).toHaveLength(1);
      const saved = JSON.parse(readFileSync(join(ctx.dir, SNAPSHOT_PATH), "utf8"));
      const s01 = (derived[0] as { stages: { id: string; members: number[] }[] }).stages.find(
        (s) => s.id === "S01",
      );
      expect(s01?.members).toEqual([301]);
      expect(saved.input.members.S01).toEqual([301]);
      expect(result.orphans).toEqual([
        { number: 302, reason: "orphan:no-parent" },
        { number: 303, reason: "orphan:stage-unresolved" },
      ]);
      expect(result.selected?.number).toBe(301);
      // sub-issue を取得の層で独自にたどらない
      for (const call of calls) expect(call.query).not.toMatch(/subIssues\s*\(/);
    } finally {
      removeTestTree(ctx.dir);
    }
  });

  it("CANDIDATE-U-RMNEXT-028: the real formatStallLines output reaches stderr unmodified", async () => {
    const { prs, issues, reviewRequests, reviewReceipts } = allKinds();
    const stallPorts: StallLoadPorts = {
      fetchGithub: () => ({ prs, issues }),
      readReviewRecords: () => ({ reviewRequests, reviewReceipts }),
      readCache: () => undefined,
      writeCache: () => undefined,
    };
    const expected = formatStallLines(
      detectStalls({ prs, issues, reviewRequests, reviewReceipts }, STALL_NOW),
    );
    expect(expected.length).toBeGreaterThan(0);
    const ctx = makeProject();
    try {
      const result = await loadRoadmapNext(
        ports(
          ctx.dir,
          { issues: [...STAGE_PARENTS, { number: 301, parent: 900, labels: ["lane:claude"] }] },
          [],
          {
            clock: () => STALL_NOW,
            stallPorts,
          },
        ),
        { lane: "claude", nowMs: STALL_NOW },
      );
      expect(result.stalls).toEqual(expected);
      const stderr = renderRoadmapNext(result, "text").stderr;
      expect(stderr.slice(stderr.length - expected.length)).toEqual(expected);
      // 滞留を取得できないときは null (unavailable の 1 行)
      const failing = await loadRoadmapNext(
        ports(ctx.dir, { issues: STAGE_PARENTS }, [], {
          clock: () => STALL_NOW,
          stallPorts: {
            ...stallPorts,
            fetchGithub: () => {
              throw new Error("down");
            },
          },
        }),
        { lane: "claude", nowMs: STALL_NOW },
      );
      expect(failing.stalls).toBeNull();
      expect(renderRoadmapNext(failing, "text").stderr).toContain(
        "stalls: unavailable (GitHub を読めない)",
      );
    } finally {
      removeTestTree(ctx.dir);
    }
  });

  it("CANDIDATE-U-RMNEXT-029 (実 command): entry commands run without a shell and map to met / unmet / unknown", () => {
    const ctx = makeProject();
    try {
      const run = createEntryCommandRunner(ctx.dir);
      const node = process.execPath;
      expect(run([node, "-e", "process.exit(0)"], 10_000)).toEqual({ exit: 0 });
      expect(run([node, "-e", "process.exit(3)"], 10_000)).toEqual({ exit: 3 });
      expect(run([node, "-e", "setTimeout(() => {}, 20000)"], 300)).toBe("timeout");
      expect(run(["ut-tdd-no-such-binary-2125"], 10_000)).toBe("error");
      // shell を通さない: shell の構文は引数のまま渡る
      expect(
        run(
          [node, "-e", "process.exit(process.argv[1] === '$(exit 7)' ? 0 : 1)", "$(exit 7)"],
          10_000,
        ),
      ).toEqual({ exit: 0 });
      const stage = (argv: string[]) => ({
        id: "S02",
        title: "s",
        parent_issue: 910,
        lane: "claude" as const,
        depends_on: [],
        entry: [{ kind: "command" as const, argv }],
        exit: [],
      });
      const deps = {
        runCommand: run,
        oracleVerdict: () => "unknown" as const,
        parentIssueState: () => "unknown" as const,
        stageById: () => undefined,
        nowMs: () => Date.now(),
      };
      expect(evaluateStageEntry(stage([node, "-e", "process.exit(0)"]), deps)).toBe("met");
      expect(evaluateStageEntry(stage([node, "-e", "process.exit(1)"]), deps)).toBe("unmet");
      expect(evaluateStageEntry(stage(["ut-tdd-no-such-binary-2125"]), deps)).toBe("unknown");
    } finally {
      removeTestTree(ctx.dir);
    }
  });
  it("CANDIDATE-U-RMNEXT-031 (取得の失敗): derive の ok = false / members = null は stale 再生か unavailable で、snapshot を上書きしない", async () => {
    const repo: FakeRepo = {
      issues: [...STAGE_PARENTS, { number: 301, parent: 900, labels: ["lane:claude"] }],
    };
    const failures: Array<typeof deriveStageMembers> = [
      async (roadmap, source) => ({ ...(await deriveStageMembers(roadmap, source)), ok: false }),
      async (roadmap, source) => {
        const out = await deriveStageMembers(roadmap, source);
        return {
          ok: true,
          stages: out.stages.map((s) => (s.id === "S01" ? { ...s, members: null } : s)),
        };
      },
    ];
    const cachedText = snapshotText(makeInput(baseSpecs(), { roadmap: cliRoadmap() }));
    for (const derive of failures) {
      // (1) 既存の snapshot あり → stale 再生 (#102)、file はバイト列が同じ
      const withCache = makeProject();
      try {
        writeProjectFile(withCache.dir, SNAPSHOT_PATH, cachedText);
        const result = await loadRoadmapNext(ports(withCache.dir, repo, [], { derive }), {
          lane: "claude",
          nowMs: NOW,
        });
        expect(result.outcome).toBe("selected");
        expect(result.selected?.number).toBe(102);
        expect(result.source).toEqual({ fetchedAt: FETCHED_AT, stale: true });
        expect(result.stalls).toEqual([]);
        expect(readFileSync(join(withCache.dir, SNAPSHOT_PATH), "utf8")).toBe(cachedText);
      } finally {
        removeTestTree(withCache.dir);
      }
      // (2) snapshot なし → unavailable、file を作らない
      const noCache = makeProject();
      try {
        const result = await loadRoadmapNext(ports(noCache.dir, repo, [], { derive }), {
          lane: "claude",
          nowMs: NOW,
        });
        expect(result.outcome).toBe("unavailable");
        expect(existsSync(join(noCache.dir, SNAPSHOT_PATH))).toBe(false);
      } finally {
        removeTestTree(noCache.dir);
      }
    }
  });

  it("CANDIDATE-U-RMNEXT-028 (境界): FR-083 の stale は null、予算の残り 0 は呼ばずに null、timeout は min(要求, 残り)", async () => {
    const { prs, issues, reviewRequests, reviewReceipts } = allKinds();
    const repo: FakeRepo = {
      issues: [...STAGE_PARENTS, { number: 301, parent: 900, labels: ["lane:claude"] }],
    };
    // (a) FR-083 の取得は失敗し、FR-083 自身のキャッシュが stale を返す → null、snapshot の stalls も null
    const staleCtx = makeProject();
    try {
      const result = await loadRoadmapNext(
        ports(staleCtx.dir, repo, [], {
          clock: () => STALL_NOW,
          stallPorts: {
            fetchGithub: () => {
              throw new Error("down");
            },
            readReviewRecords: () => ({ reviewRequests, reviewReceipts }),
            readCache: () => ({
              fetchedAt: new Date(STALL_NOW - 60_000).toISOString(),
              github: { prs, issues },
            }),
            writeCache: () => undefined,
          },
        }),
        { lane: "claude", nowMs: STALL_NOW },
      );
      expect(result.source.stale).toBe(false);
      expect(result.stalls).toBeNull();
      const saved = JSON.parse(readFileSync(join(staleCtx.dir, SNAPSHOT_PATH), "utf8"));
      expect(saved.stalls).toBeNull();
    } finally {
      removeTestTree(staleCtx.dir);
    }
    // (b)(c) 最後の GraphQL の後 (derive の中) で時計を進め、取得の予算の残りを 0 / 1000 ms にする
    for (const [left, expectedTimeouts] of [
      [0, []],
      [1000, [1000]],
    ] as const) {
      let now = NOW;
      const timeouts: number[] = [];
      const ctx = makeProject();
      try {
        const result = await loadRoadmapNext(
          ports(ctx.dir, repo, [], {
            clock: () => now,
            derive: async (roadmap, source) => {
              now = NOW + 10_000 - left;
              return deriveStageMembers(roadmap, source);
            },
            stallPorts: {
              fetchGithub: (timeoutMs) => {
                timeouts.push(timeoutMs);
                return { prs, issues };
              },
              readReviewRecords: () => ({ reviewRequests, reviewReceipts }),
              readCache: () => undefined,
              writeCache: () => undefined,
            },
          }),
          { lane: "claude", nowMs: NOW },
        );
        expect(result.source.stale).toBe(false);
        expect(timeouts).toEqual([...expectedTimeouts]);
        if (left === 0) expect(result.stalls).toBeNull();
        else expect(result.stalls).not.toBeNull();
      } finally {
        removeTestTree(ctx.dir);
      }
    }
  });
});
