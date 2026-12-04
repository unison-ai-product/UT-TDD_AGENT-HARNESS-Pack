/**
 * Issue #2108: GitHub 応答から滞留の検出の入力への変換 (UTV4-FR-083、L6 §8.2 の変換)。
 * `CANDIDATE-U-STALL-022` (toGithubSnapshot)。純粋関数に fixture の応答を渡すだけで、`gh` は呼ばない。
 */
import { describe, expect, it } from "vitest";
import { detectStalls } from "../src/handover/stall-detection.ts";
import { toGithubSnapshot } from "../src/handover/stall-snapshot.ts";
import { ago, input, NOW, receipt, request } from "./support/stall-detection-fixture.ts";
import {
  check,
  commentNode,
  nodes,
  type PrNodeSpec,
  prNode,
  pushEvent,
  raw,
} from "./support/stall-snapshot-fixture.ts";

const firstPr = (spec: PrNodeSpec, overrides: Parameters<typeof raw>[0] = {}) =>
  toGithubSnapshot(raw({ pullRequests: [prNode(spec)], ...overrides })).prs[0];

describe("Issue #2108: toGithubSnapshot (FR-083, L6 §8.2)", () => {
  it("CANDIDATE-U-STALL-022: readyAt is the latest ready event, else createdAt", () => {
    const snapshot = toGithubSnapshot(
      raw({
        pullRequests: [prNode({ ready: [ago(100), ago(50)] }), prNode({ number: 302 })],
      }),
    );
    const [withEvents, without] = snapshot.prs;
    expect(withEvents?.readyAt).toBe(ago(50));
    expect(without?.readyAt).toBe(without?.createdAt);
  });

  it("CANDIDATE-U-STALL-022: headChangedAt uses only updates tied to the current head", () => {
    const changed = (spec: PrNodeSpec, pushEvents: Array<Record<string, unknown>> = []) =>
      firstPr(spec, { pushEvents })?.headChangedAt;
    // (a) 現在の head への force push、(b) 現在の head と branch の PushEvent。
    expect(changed({ forcePushed: [{ at: ago(30), after: "H1" }] })).toBe(ago(30));
    expect(changed({}, [pushEvent("H1", ago(10))])).toBe(ago(10));
    // (c) どちらも無い。
    expect(changed({})).toBeNull();
    // (d) H2 への force push (T-60m) の後に、H1 へ通常 push で戻した (T-10m)。時刻は T-10m。
    expect(
      changed({ forcePushed: [{ at: ago(60), after: "H2" }] }, [pushEvent("H1", ago(10))]),
    ).toBe(ago(10));
    // (e) 別の head への force push だけ、(f) 別の branch への H1 の push だけ。
    expect(changed({ forcePushed: [{ at: ago(10), after: "H2" }] })).toBeNull();
    expect(changed({}, [pushEvent("H1", ago(10), "refs/heads/other")])).toBeNull();
    // (g) H1 への force push (T-120m)、H2 への force push (T-60m)、H1 へ戻した PushEvent が未反映。
    expect(
      changed({
        forcePushed: [
          { at: ago(120), after: "H1" },
          { at: ago(60), after: "H2" },
        ],
      }),
    ).toBeNull();
    // 同じ head への更新が複数あれば遅い方。PushEvent 以外のイベントは無視する。
    expect(
      changed({ forcePushed: [{ at: ago(40), after: "H1" }] }, [
        pushEvent("H1", ago(20)),
        {
          type: "WatchEvent",
          created_at: ago(1),
          payload: { head: "H1", ref: "refs/heads/feature/x" },
        },
      ]),
    ).toBe(ago(20));
  });

  it("CANDIDATE-U-STALL-022: requiredChecks needs every required name to be reported and green", () => {
    const required = (checks: Array<Record<string, unknown>>, spec: PrNodeSpec = {}) =>
      firstPr({ checks, ...spec })?.requiredChecks;
    const a = check({ name: "A", at: ago(40) });
    const b = check({ name: "B", at: ago(30) });
    // (a) 必須 2 件が成功、必須でない失敗は見ない。completedAt は必須だけの最大。
    expect(required([a, b, check({ name: "C", success: false, at: ago(5) })])).toEqual({
      headSha: "H1",
      allSuccess: true,
      completedAt: ago(30),
    });
    // (b) 1 件が失敗、(c) 1 件が未報告 (応答に無い)。
    expect(required([a, check({ name: "B", success: false })])?.allSuccess).toBe(false);
    expect(required([a])).toEqual({ headSha: "H1", allSuccess: false, completedAt: null });
    // (d) 必須の名前の集合が空。
    const empty = firstPr({ checks: [a, b] }, { requiredContexts: { main: [] } })?.requiredChecks;
    expect(empty?.allSuccess).toBe(false);
    // (e) 必須の check の完了時刻が無い。
    expect(required([a, check({ name: "B", at: null })])?.completedAt).toBeNull();
    // (f) 応答の commit が現在の head と別: headSha は応答の commit で、merge-waiting の根拠にならない。
    const old = firstPr({ headRefOid: "H1", commitOid: "H0", checks: [a, b] });
    expect(old?.headSha).toBe("H1");
    expect(old?.requiredChecks.headSha).toBe("H0");
    // 現在の head 宛ての有効な PASS の受領を与える。check の head が現在の head と一致するときだけ
    // merge-waiting が出る (対照)。H0 のものでは出ない。
    const stallKinds = (pr: typeof old) =>
      detectStalls(
        input({
          prs: pr ? [pr] : [],
          reviewRequests: [request({ requestedAt: ago(120) })],
          reviewReceipts: [receipt({ at: ago(100) })],
        }),
        NOW,
      ).map((item) => item.kind);
    expect(stallKinds(firstPr({ checks: [a, b] }))).toContain("merge-waiting");
    expect(stallKinds(old)).not.toContain("merge-waiting");
    // (g) 同名の check が複数あれば、最も遅い完了のものを使う。
    const rerun = required([
      check({ name: "A", success: false, at: ago(50) }),
      check({ name: "A", at: ago(30) }),
      b,
    ]);
    expect(rerun?.allSuccess).toBe(true);
    expect(rerun?.completedAt).toBe(ago(30));
    // StatusContext (name = context) も必須として見る。
    const context = firstPr(
      { checks: [check({ name: "legacy/ci", type: "StatusContext", at: ago(20) })] },
      { requiredContexts: { main: ["legacy/ci"] } },
    )?.requiredChecks;
    expect(context).toEqual({ headSha: "H1", allSuccess: true, completedAt: ago(20) });
  });

  it("CANDIDATE-U-STALL-022: every fetched comment is kept, in order, with the author login", () => {
    const comments = Array.from({ length: 150 }, (_, index) => commentNode(index));
    const kept = firstPr({ comments })?.comments ?? [];
    expect(kept).toHaveLength(150);
    expect(kept[0]).toEqual({ author: "u0", createdAt: ago(1000), body: "c0" });
    expect(kept.at(-1)?.body).toBe("c149");
    const anonymous = firstPr({ comments: [{ author: null, createdAt: ago(1), body: "x" }] });
    expect(anonymous?.comments[0]?.author).toBe("");
  });

  it("CANDIDATE-U-STALL-022: only OPEN pull requests and issues are kept", () => {
    const snapshot = toGithubSnapshot(
      raw({
        pullRequests: [prNode({ number: 301 }), prNode({ number: 302, state: "MERGED" })],
        issues: [
          { number: 50, state: "OPEN", comments: nodes([]) },
          { number: 51, state: "CLOSED", comments: nodes([]) },
        ],
      }),
    );
    expect(snapshot.prs.map((value) => value.number)).toEqual([301]);
    expect(snapshot.issues.map((value) => value.number)).toEqual([50]);
  });
});
