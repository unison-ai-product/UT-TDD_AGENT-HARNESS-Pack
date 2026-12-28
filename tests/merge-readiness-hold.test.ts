import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { HoldFacts } from "../src/feedback/merge-hold.ts";
import {
  type CommitStatusEntry,
  collectPaged,
  type HoldActionPorts,
  type HoldStatusPorts,
  holdPullRequest,
  publishAllHoldStatuses,
  publishHoldStatus,
  releasePullRequest,
  resolveAllOpenTargets,
} from "../src/feedback/merge-hold-status.ts";

// Issue #2793 / L7-merge-readiness-required-check-test-design (CANDIDATE-U-MRDY-011〜014、PR-B: merge-hold 部分)。
// gh は port で注入し、実ネットワークは使わない。

const HEAD = "a".repeat(40);
const T0 = "2026-12-18T05:00:00.000Z";
const EARLIER = "2026-12-18T04:00:00.000Z";
const LATER = "2026-12-18T06:00:00.000Z";

const clean: HoldFacts = { prLabels: [], issues: [], unreadable: [], labelsReadable: true };

interface Recorder {
  statuses: Array<{ sha: string; context: string; state: string; description: string }>;
  ports: HoldStatusPorts;
}

function recorder(input: {
  reads: HoldFacts[];
  existing?: CommitStatusEntry[];
  sharing?: Record<number, HoldFacts[]>;
}): Recorder {
  const statuses: Recorder["statuses"] = [];
  let read = 0;
  const sharedReads: Record<number, number> = {};
  return {
    statuses,
    ports: {
      viewPullRequest: () => ({ headRefOid: HEAD, state: "OPEN" }),
      listOpenPullRequestsWithHead: () => [9, ...Object.keys(input.sharing ?? {}).map(Number)],
      readHoldFacts: (pr) => {
        const own = input.sharing?.[pr];
        if (own !== undefined)
          return own[Math.min(sharedReads[pr] ?? 0, own.length - 1)] as HoldFacts;
        const facts = input.reads[Math.min(read, input.reads.length - 1)] as HoldFacts;
        read += 1;
        return facts;
      },
      listCommitStatuses: () => [
        ...[...statuses].reverse().map((s) => ({ ...s })),
        ...(input.existing ?? []),
      ],
      createCommitStatus: (status) => void statuses.push(status),
    },
  };
}

const issue7 = (state: "OPEN" | "CLOSED", labels: string[]): HoldFacts => ({
  ...clean,
  issues: [{ number: 7, state, labels }],
});

describe("merge-hold status (CANDIDATE-U-MRDY-011)", () => {
  const run = async (rec: Recorder) =>
    publishHoldStatus({ pr: 9, ports: rec.ports, now: () => T0 });

  it("CANDIDATE-U-MRDY-011 (a) ラベル無しは success", async () => {
    const rec = recorder({ reads: [clean] });
    await run(rec);
    expect(rec.statuses).toEqual([
      { sha: HEAD, context: "merge-hold", state: "success", description: `no hold at=${T0}` },
    ]);
  });

  it("CANDIDATE-U-MRDY-011 (b) PR の hold ラベルは failure hold_pr_label", async () => {
    const rec = recorder({ reads: [{ ...clean, prLabels: ["hold"] }] });
    await run(rec);
    expect(rec.statuses).toHaveLength(1);
    expect(rec.statuses[0]?.state).toBe("failure");
    expect(rec.statuses[0]?.description).toBe(`hold_pr_label at=${T0}`);
  });

  it("CANDIDATE-U-MRDY-011 (c) open な参照 Issue の hold は failure hold_issue:#7", async () => {
    const rec = recorder({ reads: [issue7("OPEN", ["hold"])] });
    await run(rec);
    expect(rec.statuses[0]?.state).toBe("failure");
    expect(rec.statuses[0]?.description).toBe(`hold_issue:#7 at=${T0}`);
  });

  it("CANDIDATE-U-MRDY-011 (d) closed な参照 Issue の hold は success", async () => {
    const rec = recorder({ reads: [issue7("CLOSED", ["hold"])] });
    await run(rec);
    expect(rec.statuses[0]?.state).toBe("success");
  });

  it("CANDIDATE-U-MRDY-011 (e) Issue のラベルを読めなければ failure hold_labels_unreadable", async () => {
    const rec = recorder({ reads: [{ ...clean, unreadable: [7] }] });
    await run(rec);
    expect(rec.statuses[0]?.state).toBe("failure");
    expect(rec.statuses[0]?.description).toBe(`hold_labels_unreadable at=${T0}`);
  });

  it("CANDIDATE-U-MRDY-011 (f) 1 回目と 2 回目で hold が変わったら failure hold_facts_changed、success は 0 回", async () => {
    const rec = recorder({ reads: [clean, issue7("OPEN", ["hold"])] });
    await run(rec);
    expect(rec.statuses.map((s) => s.state)).toEqual(["failure"]);
    expect(rec.statuses[0]?.description).toBe(`hold_facts_changed at=${T0}`);
  });

  it("CANDIDATE-U-MRDY-011 (g) at= が t0 より新しい既存の status があれば書かない (stale_decision_skipped)", async () => {
    const rec = recorder({
      reads: [clean],
      existing: [
        { context: "merge-hold", state: "failure", description: `hold_pr_label at=${LATER}` },
      ],
    });
    const result = await run(rec);
    expect(rec.statuses).toHaveLength(0);
    expect(result.reason).toBe("stale_decision_skipped");
    expect(result.written).toBe(false);
  });

  it("CANDIDATE-U-MRDY-011 (h) at= が t0 より古い既存の status は上書きして success を 1 回書く", async () => {
    const rec = recorder({
      reads: [clean],
      existing: [
        { context: "merge-hold", state: "failure", description: `hold_pr_label at=${EARLIER}` },
      ],
    });
    await run(rec);
    expect(rec.statuses).toEqual([
      { sha: HEAD, context: "merge-hold", state: "success", description: `no hold at=${T0}` },
    ]);
  });
});

describe("同じ head SHA を共有する PR (CANDIDATE-U-MRDY-011 の SHA 単位の判定)", () => {
  const run = async (rec: Recorder, pr = 9) =>
    publishHoldStatus({ pr, ports: rec.ports, now: () => T0 });

  it("CANDIDATE-U-MRDY-011 (i) 同じ SHA の PR B が hold なら、hold の無い PR A の判定も failure", async () => {
    // PR 9 (A) は hold 無し、PR 10 (B) は hold あり。どちらの event から走っても failure になる。
    const rec = recorder({
      reads: [clean],
      sharing: { 10: [{ ...clean, prLabels: ["hold"] }] },
    });
    await run(rec);
    expect(rec.statuses).toHaveLength(1);
    expect(rec.statuses[0]?.state).toBe("failure");
    expect(rec.statuses[0]?.description).toBe(`pr#10:hold_pr_label at=${T0}`);
  });

  it("CANDIDATE-U-MRDY-011 (j) 同じ SHA のどの PR にも hold が無ければ success", async () => {
    const rec = recorder({ reads: [clean], sharing: { 10: [clean] } });
    await run(rec);
    expect(rec.statuses.map((s) => s.state)).toEqual(["success"]);
  });

  it("CANDIDATE-U-MRDY-011 (k) 同じ SHA の PR の hold が 2 回の読み取りの間に付いたら hold_facts_changed", async () => {
    const rec = recorder({
      reads: [clean],
      sharing: { 10: [clean, { ...clean, prLabels: ["hold"] }] },
    });
    // 読み取り回数は PR ごとに数える。2 回目の観測で PR 10 の事実が変わる。
    const original = rec.ports.readHoldFacts;
    const counts: Record<number, number> = {};
    rec.ports.readHoldFacts = (pr) => {
      counts[pr] = (counts[pr] ?? 0) + 1;
      return pr === 10
        ? counts[pr] === 1
          ? clean
          : { ...clean, prLabels: ["hold"] }
        : original(pr);
    };
    await run(rec);
    expect(rec.statuses.map((s) => [s.state, s.description])).toEqual([
      ["failure", `hold_facts_changed at=${T0}`],
    ]);
  });
});

describe("lock した SHA だけに書く (CANDIDATE-U-MRDY-011)", () => {
  it("CANDIDATE-U-MRDY-011 (m) resolve の後に head が更新されたら (X → Y) 何も書かない", async () => {
    const rec = recorder({ reads: [clean] });
    const result = await publishHoldStatus({
      pr: 9,
      sha: "b".repeat(40),
      ports: rec.ports,
      now: () => T0,
    });
    expect(rec.statuses).toHaveLength(0);
    expect(result.reason).toBe("head_moved_skipped");
    expect(result.written).toBe(false);
  });

  it("CANDIDATE-U-MRDY-011 (n) lock した SHA が今の head と同じなら、その SHA に書く", async () => {
    const rec = recorder({ reads: [clean] });
    await publishHoldStatus({ pr: 9, sha: HEAD, ports: rec.ports, now: () => T0 });
    expect(rec.statuses.map((s) => [s.sha, s.state])).toEqual([[HEAD, "success"]]);
  });
});

describe("ページ送り (merge-hold の最新 status の取りこぼし防止)", () => {
  it("CANDIDATE-U-MRDY-011 (l) 2 ページ目にある新しい merge-hold の failure を読んで、古い判定を書かない", async () => {
    const pages: CommitStatusEntry[][] = [
      Array.from({ length: 100 }, (_, i) => ({
        context: `other-${i}`,
        state: "success",
        description: "",
      })),
      [{ context: "merge-hold", state: "failure", description: `hold_pr_label at=${LATER}` }],
    ];
    const asked: number[] = [];
    const all = await collectPaged((page) => {
      asked.push(page);
      return pages[page - 1] ?? [];
    }, 100);
    expect(asked).toEqual([1, 2]);
    const rec = recorder({ reads: [clean], existing: all });
    const result = await publishHoldStatus({ pr: 9, ports: rec.ports, now: () => T0 });
    expect(result.reason).toBe("stale_decision_skipped");
    expect(rec.statuses).toHaveLength(0);
  });

  it("49 ページ満杯の後、50 ページ目で終端を確認した全件を返す", async () => {
    const requested: number[] = [];
    const pages = [
      ...Array.from({ length: 49 }, (_, page) =>
        Array.from({ length: 100 }, (_, i) => ({ context: `page-${page + 1}-${i}` })),
      ),
      [{ context: "terminal-page-entry" }],
    ];
    const all = await collectPaged((page) => {
      requested.push(page);
      return pages[page - 1] ?? [];
    }, 100);

    expect(requested).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect(all).toHaveLength(49 * 100 + 1);
    expect(all.at(-1)).toEqual({ context: "terminal-page-entry" });
  });

  it("50 ページ目が満杯なら部分 status で判定・投稿しない", async () => {
    const statuses: Array<{ state: string; description: string }> = [];
    const requested: number[] = [];
    const pages = Array.from({ length: 50 }, (_, page) =>
      Array.from({ length: 100 }, (_, i) => ({
        context: `other-${page}-${i}`,
        state: "success",
        description: "",
      })),
    );
    const ports: HoldStatusPorts = {
      viewPullRequest: () => ({ headRefOid: HEAD, state: "OPEN" }),
      readHoldFacts: () => clean,
      listOpenPullRequestsWithHead: () => [9],
      listCommitStatuses: (_sha) =>
        collectPaged((page) => {
          requested.push(page);
          return pages[page - 1] ?? [];
        }, 100),
      createCommitStatus: (entry) => void statuses.push(entry),
    };
    await expect(publishHoldStatus({ pr: 9, ports, now: () => T0 })).rejects.toThrow(
      "pagination limit reached before terminal page",
    );
    expect(requested).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect(statuses).toHaveLength(0);
  });
});

describe("並行 run の逆順投稿の収束 (CANDIDATE-U-MRDY-019)", () => {
  it("CANDIDATE-U-MRDY-019 古い success → 新しい failure → 古い success の投稿 → reconcile → 最終 failure", async () => {
    let facts: HoldFacts = clean;
    const store: Array<{ state: string; description: string }> = [];
    let statusListCalls = 0;
    const ports: HoldStatusPorts = {
      viewPullRequest: () => ({ headRefOid: HEAD, state: "OPEN" }),
      listOpenPullRequestsWithHead: () => [9],
      readHoldFacts: () => facts,
      listCommitStatuses: () => {
        statusListCalls += 1;
        const snapshot = [...store].reverse().map((s) => ({ context: "merge-hold", ...s }));
        if (statusListCalls === 1) {
          // 古い run の「既存 status 確認」の直後に、新しい run が hold を判定して failure を投稿する。
          facts = { ...clean, prLabels: ["hold"] };
          store.push({ state: "failure", description: `hold_pr_label at=${LATER}` });
        }
        return snapshot;
      },
      createCommitStatus: (s) => void store.push({ state: s.state, description: s.description }),
    };
    await publishHoldStatus({ pr: 9, ports, now: () => T0 });
    expect(store.map((s) => s.state)).toEqual(["failure", "success", "failure"]);
    expect(store.at(-1)?.state).toBe("failure");
  });
});

describe("再読み取りの失敗は failure で終える (CANDIDATE-U-MRDY-019)", () => {
  it("CANDIDATE-U-MRDY-019 success の投稿後の再読み取りが失敗したら failure を投稿し、success を残さない", async () => {
    const store: string[] = [];
    let views = 0;
    const ports: HoldStatusPorts = {
      viewPullRequest: () => {
        views += 1;
        // 判定の 2 回の observe は通し、投稿後の再読み取りで失敗させる。
        if (views > 2) throw new Error("gh down");
        return { headRefOid: HEAD, state: "OPEN" };
      },
      listOpenPullRequestsWithHead: () => [9],
      readHoldFacts: () => clean,
      listCommitStatuses: () => [],
      createCommitStatus: (s) => void store.push(s.state),
    };
    const result = await publishHoldStatus({ pr: 9, ports, now: () => T0 });
    expect(store).toEqual(["success", "failure"]);
    expect(result.state).toBe("failure");
    expect(result.reason).toBe("reconcile_failed");
  });
});

describe("全 open PR への出し直し (CANDIDATE-U-MRDY-020)", () => {
  it("CANDIDATE-U-MRDY-020 1 つの PR の event で走った run でも、全 open PR を head ごとに 1 件で対象にする", async () => {
    const heads: Record<number, string> = {
      3: "b".repeat(40),
      5: HEAD,
      8: HEAD,
      9: "c".repeat(40),
    };
    const pages = [
      [
        { number: 9, body: "" },
        { number: 3, body: "" },
      ],
      [
        { number: 5, body: "" },
        { number: 8, body: "" },
      ],
    ];
    const { targets } = await resolveAllOpenTargets({
      listOpenPullRequests: (page) => pages[page - 1] ?? [],
      viewPullRequest: (pr) => ({ headRefOid: heads[pr] as string, state: "OPEN" }),
    });
    expect(targets).toEqual([
      { pr: 3, sha: "b".repeat(40) },
      { pr: 5, sha: HEAD },
      { pr: 9, sha: "c".repeat(40) },
    ]);
  });
});

describe("同じ head を共有する PR の hold は代表 PR でも落とさない (CANDIDATE-U-MRDY-020)", () => {
  it("CANDIDATE-U-MRDY-020 同じ head の PR 9 (hold 無し、代表) と PR 10 (hold) で、head には failure が付く", async () => {
    const rec = recorder({
      reads: [clean],
      sharing: { 10: [{ ...clean, prLabels: ["hold"] }] },
    });
    const { targets } = await resolveAllOpenTargets({
      listOpenPullRequests: (page) =>
        page === 1
          ? [
              { number: 9, body: "" },
              { number: 10, body: "" },
            ]
          : [],
      viewPullRequest: () => ({ headRefOid: HEAD, state: "OPEN" }),
    });
    expect(targets).toEqual([{ pr: 9, sha: HEAD }]);
    await publishHoldStatus({ pr: 9, sha: HEAD, ports: rec.ports, now: () => T0 });
    expect(rec.statuses.at(-1)?.state).toBe("failure");
    expect(rec.statuses.at(-1)?.description).toContain("pr#10:hold_pr_label");
  });
});

describe("全件出しの失敗の分離 (CANDIDATE-U-MRDY-020)", () => {
  it("CANDIDATE-U-MRDY-020 1 つの head の失敗で他を止めず、失敗は最後にまとめて返す", async () => {
    const rec = recorder({ reads: [clean] });
    const ports: HoldStatusPorts = {
      ...rec.ports,
      viewPullRequest: (pr) => {
        if (pr === 3) throw new Error("gh down");
        return { headRefOid: HEAD, state: "OPEN" };
      },
    };
    const all = await publishAllHoldStatuses({
      targets: [
        { pr: 3, sha: "b".repeat(40) },
        { pr: 9, sha: HEAD },
      ],
      ports,
      now: () => T0,
    });
    expect(all.failed).toEqual([{ pr: 3, sha: "b".repeat(40), error: "gh down" }]);
    expect(all.results.map((r) => r.pr)).toEqual([9]);
    expect(rec.statuses.at(-1)?.state).toBe("success");
  });
});

describe("対象の取得の失敗の分離 (CANDIDATE-U-MRDY-020)", () => {
  it("CANDIDATE-U-MRDY-020 2 件目の PR の head 取得が失敗しても他は対象に残り、失敗は列挙する", async () => {
    const resolved = await resolveAllOpenTargets({
      listOpenPullRequests: (page) =>
        page === 1
          ? [
              { number: 3, body: "" },
              { number: 5, body: "" },
              { number: 8, body: "", head: { sha: "d".repeat(40) } },
            ]
          : [],
      viewPullRequest: (pr) => {
        if (pr === 5) throw new Error("gh down");
        return { headRefOid: "b".repeat(40), state: "OPEN" };
      },
    });
    expect(resolved.targets).toEqual([
      { pr: 3, sha: "b".repeat(40) },
      { pr: 8, sha: "d".repeat(40) },
    ]);
    expect(resolved.failed).toEqual([{ pr: 5, error: "gh down" }]);
  });

  it("CANDIDATE-U-MRDY-020 PR 一覧の取得そのものが失敗したら投げる (何も投稿しない)", async () => {
    await expect(
      resolveAllOpenTargets({
        listOpenPullRequests: () => {
          throw new Error("list down");
        },
        viewPullRequest: () => ({ headRefOid: HEAD, state: "OPEN" }),
      }),
    ).rejects.toThrow("list down");
  });
});

describe("pr hold / release (CANDIDATE-U-MRDY-014)", () => {
  function actions(): { calls: string[]; ports: HoldActionPorts } {
    const calls: string[] = [];
    return {
      calls,
      ports: {
        addLabel: (pr, label) => void calls.push(`addLabel:${pr}:${label}`),
        removeLabel: (pr, label) => void calls.push(`removeLabel:${pr}:${label}`),
        disableAutoMerge: (pr) => void calls.push(`disableAutoMerge:${pr}`),
        commentPullRequest: (pr, body) => void calls.push(`comment:${pr}:${body}`),
      },
    };
  }

  it("CANDIDATE-U-MRDY-014 hold はラベルと予約解除の両方、comment と receipt に理由を残す。release はラベルを外す", async () => {
    const root = mkdtempSync(join(tmpdir(), "mrdy014-"));
    try {
      const { calls, ports } = actions();
      const held = await holdPullRequest({
        repoRoot: root,
        pr: 5,
        reason: "二回目の review 待ち",
        ports,
        now: () => T0,
      });
      expect(calls).toEqual([
        "addLabel:5:hold",
        "disableAutoMerge:5",
        "comment:5:merge hold: 二回目の review 待ち",
      ]);
      const receipt = JSON.parse(readFileSync(held.receiptPath, "utf8"));
      expect(receipt).toMatchObject({
        receiptKind: "hold",
        pr: 5,
        action: "hold",
        reason: "二回目の review 待ち",
      });
      // review dispatch が読む receipts/ には置かない (未知の kind が invalid_receipt_fields になるため)。
      expect(existsSync(join(root, ".ut-tdd", "review", "receipts"))).toBe(false);

      calls.length = 0;
      await releasePullRequest({ repoRoot: root, pr: 5, ports, now: () => LATER });
      expect(calls).toEqual(["removeLabel:5:hold"]);
      expect(readdirSync(join(root, ".ut-tdd", "review", "hold-receipts"))).toHaveLength(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
