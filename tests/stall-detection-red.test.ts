/**
 * Issue #2073 Red: 滞留の検出 (UTV4-FR-083 / UTV4-AC-099)。
 *
 * 凍結済みの L6 `stall-detection.md` と L7 `L7-stall-detection-test-design.md` の
 * `CANDIDATE-U-STALL-*` を、実装 (`src/handover/stall-detection.ts`) が無いことで Red になる
 * test にする。Red は `it.fails` で表す (実装が入ると反転して fail するので、Green の PR で
 * `it.fails` を `it` に戻す)。
 *
 * Red の理由: 実装 module が存在しないこと。最初の test (`Red reason`) が、その理由と
 * fixture の自己整合を `it.fails` ではなく通常の `it` で固定する。
 *
 * この file が扱わない oracle (理由は PR 本文):
 * - `CANDIDATE-U-STALL-019` (b): FR-082 (`roadmap next`) の Green の後に有効になる。
 * - `CANDIDATE-U-STALL-017` (a): 既定のしきい値の値そのものの固定。30 分の 2 つは仮の値
 *   (#1465) なので、本 file は 30 分の 2 つを明示的に注入し、既定値を固定しない。
 * - `CANDIDATE-U-STALL-018`、`019` (c): `loadStallInputs` と unavailable の表示の形が
 *   L6 で凍結されていない。
 */
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_REVIEW_DISPATCH_SLA } from "../src/feedback/review-dispatch.ts";
import {
  ago,
  brief,
  detect,
  type FixturePr,
  type FixtureRequest,
  input,
  kinds,
  NOW,
  pr,
  receipt,
  request,
  stallModulePath,
} from "./support/stall-detection-fixture.ts";
import { mergeReady, PROVISIONAL } from "./support/stall-detection-scenarios.ts";

describe("Issue #2073 Red: stall detection (FR-083)", () => {
  it("Red reason: the only missing piece is the implementation module", () => {
    expect(existsSync(stallModulePath())).toBe(false);
    expect(ago(61)).toBe("2026-11-30T10:59:00.000Z");
    expect(ago(59, 59)).toBe("2026-11-30T11:00:01.000Z");
    expect(NOW).toBe(Date.parse("2026-11-30T12:00:00.000Z"));
  });

  it.fails("CANDIDATE-U-STALL-001: review request past the threshold is reported", async () => {
    const items = await detect(input({ prs: [pr()], reviewRequests: [request()] }));
    expect(brief(items)).toEqual([
      {
        kind: "review-unanswered",
        subject: "pr#301",
        lane: "codex",
        elapsedMin: 61,
        thresholdMin: 60,
        status: "stalled",
      },
    ]);
    expect(items[0]?.startedAt).toBe(ago(61));
  });

  it.fails("CANDIDATE-U-STALL-002: boundary is >= threshold and follows the SLA", async () => {
    const at = (min: number, sec: number) =>
      detect(input({ prs: [pr()], reviewRequests: [request({ requestedAt: ago(min, sec) })] }));
    const exact = await at(60, 0);
    expect(brief(exact)).toEqual([
      expect.objectContaining({ kind: "review-unanswered", elapsedMin: 60, thresholdMin: 60 }),
    ]);
    expect(await at(59, 59)).toEqual([]);
    const original = DEFAULT_REVIEW_DISPATCH_SLA.verdictMinutes;
    try {
      DEFAULT_REVIEW_DISPATCH_SLA.verdictMinutes = 90;
      expect(await at(60, 0)).toEqual([]);
      expect(brief(await at(90, 0))).toEqual([
        expect.objectContaining({ kind: "review-unanswered", elapsedMin: 90, thresholdMin: 90 }),
      ]);
    } finally {
      DEFAULT_REVIEW_DISPATCH_SLA.verdictMinutes = original;
    }
  });

  it.fails("CANDIDATE-U-STALL-003: only a valid verdict resolves the request", async () => {
    const run = (receipts: ReturnType<typeof receipt>[]) =>
      detect(input({ prs: [pr()], reviewRequests: [request()], reviewReceipts: receipts }));
    const stillStalled = [
      [receipt({ kind: "acknowledged", verdict: undefined })],
      [receipt({ kind: "in_review", verdict: undefined })],
      [receipt({ head: "H0" })],
      [receipt({ reviewRevision: "r0" })],
      [receipt({ memoryId: "other" })],
      [receipt({ reviewerFamily: "claude" })],
      [receipt({ at: ago(70) })],
    ];
    for (const receipts of stillStalled) {
      expect(kinds(await run(receipts))).toEqual(["review-unanswered"]);
    }
    for (const receipts of [[receipt()], [receipt({ verdict: "FLAG" })]]) {
      expect(await run(receipts)).toEqual([]);
    }
  });

  it.fails("CANDIDATE-U-STALL-004: a changed head reports head-mismatch only", async () => {
    const stale = request({ requestedAt: ago(90) });
    const changed = pr({ headSha: "H2", headChangedAt: ago(10), committedDate: ago(60 * 24) });
    const items = await detect(input({ prs: [changed], reviewRequests: [stale] }));
    expect(brief(items)).toEqual([
      {
        kind: "head-mismatch",
        subject: "pr#301",
        lane: "claude",
        elapsedMin: 10,
        thresholdMin: 0,
        status: "stalled",
      },
    ]);
    expect(items[0]?.startedAt).toBe(ago(10));
    const unknown = pr({ headSha: "H2", headChangedAt: null, committedDate: ago(60 * 24) });
    const incomplete = await detect(input({ prs: [unknown], reviewRequests: [stale] }));
    expect(brief(incomplete)).toEqual([
      expect.objectContaining({ kind: "head-mismatch", elapsedMin: 0, status: "data_incomplete" }),
    ]);
  });

  it.fails("CANDIDATE-U-STALL-005: head-mismatch is limited to a missing re-request", async () => {
    const flagged = [request({ requestedAt: ago(90) })];
    const flag = [receipt({ verdict: "FLAG", at: ago(80) })];
    const h2 = pr({ headSha: "H2", headChangedAt: ago(10) });
    const reRequest = request({
      memoryId: "m2",
      exactHead: "H2",
      reviewRevision: "r2",
      requestedAt: ago(5),
    });
    // (i) 再依頼済みなら何も出ない。
    const i = input({ prs: [h2], reviewRequests: [...flagged, reRequest], reviewReceipts: flag });
    expect(await detect(i)).toEqual([]);
    // (ii) 依頼が 1 件も無い PR は head-mismatch ではない (ready-no-request の領分)。
    expect(await detect(input({ prs: [h2] }))).toEqual([]);
    // (iii) 再依頼が無ければ出る。
    const iii = input({ prs: [h2], reviewRequests: flagged, reviewReceipts: flag });
    expect(kinds(await detect(iii))).toEqual(["head-mismatch"]);
    // (iv) head を進めていない PR は review-unanswered だけ。
    const iv = input({ prs: [pr()], reviewRequests: [request({ requestedAt: ago(61) })] });
    expect(kinds(await detect(iv))).toEqual(["review-unanswered"]);
  });

  it.fails("CANDIDATE-U-STALL-006: merge-waiting starts at the later time", async () => {
    const items = await detect(mergeReady(ago(40), ago(30)));
    expect(brief(items)).toEqual([
      {
        kind: "merge-waiting",
        subject: "pr#301",
        lane: "control",
        elapsedMin: 30,
        thresholdMin: 30,
        status: "stalled",
      },
    ]);
    expect(items[0]?.startedAt).toBe(ago(30));
    // 逆順: PASS が遅いと起点は PASS。5 分では出ない。
    expect(await detect(mergeReady(ago(5), ago(40)))).toEqual([]);
    const late = await detect(mergeReady(ago(30), ago(40)));
    expect(late).toHaveLength(1);
    expect(late[0]?.startedAt).toBe(ago(30));
    expect(late[0]?.elapsedMin).toBe(30);
  });

  it.fails("CANDIDATE-U-STALL-007: invalid PASS or check never waits", async () => {
    const check = ago(30);
    const none = async (value: ReturnType<typeof input>) =>
      expect(kinds(await detect(value))).not.toContain("merge-waiting");
    await none(mergeReady(ago(40), ago(29, 59)));
    // (ii) 現 head H1・現行の依頼あり・PASS の対象だけ古い head H0。review は未応答のまま。
    const wrongHead = mergeReady(ago(40), check);
    wrongHead.reviewReceipts = [receipt({ head: "H0", at: ago(40) })];
    expect(kinds(await detect(wrongHead))).toEqual(["review-unanswered"]);
    // (iii) check が古い head H0 のもの。
    const old = input({
      prs: [pr({ requiredChecks: { headSha: "H0", allSuccess: true, completedAt: check } })],
      reviewRequests: [request({ requestedAt: ago(120) })],
      reviewReceipts: [receipt({ at: ago(40) })],
      thresholds: PROVISIONAL,
    });
    await none(old);
    const failing = { headSha: "H1", allSuccess: false, completedAt: check };
    await none(mergeReady(ago(40), check, { requiredChecks: failing }));
    await none(mergeReady(ago(40), check, { isDraft: true }));
    await none(mergeReady(ago(40), check, { mergeable: "CONFLICTING" }));
    await none(mergeReady(ago(40), check, { labels: ["do-not-merge"] }));
    await none(mergeReady(ago(40), check, { state: "MERGED" }));
    // (ix) FLAG は何も出ない。
    const flag = mergeReady(ago(40), check);
    flag.reviewReceipts = [receipt({ verdict: "FLAG", at: ago(40) })];
    expect(await detect(flag)).toEqual([]);
    // (x) 現 head の依頼が無く PASS だけ: head-mismatch だけ。
    const mismatch = mergeReady(ago(40), check);
    mismatch.reviewRequests = [request({ exactHead: "H0", requestedAt: ago(120) })];
    expect(kinds(await detect(mismatch))).toEqual(["head-mismatch"]);
    // (xi) 新 revision の依頼が未応答で、旧 revision の PASS しかない。
    const stale = mergeReady(ago(40), check);
    stale.reviewRequests = [
      request({ requestedAt: ago(120) }),
      request({ memoryId: "m2", reviewRevision: "r2", requestedAt: ago(61) }),
    ];
    expect(kinds(await detect(stale))).toEqual(["review-unanswered"]);
    // (xii) 依頼と同 family の PASS、(xiii) 依頼より前の PASS。
    const same = mergeReady(ago(40), check);
    same.reviewReceipts = [receipt({ reviewerFamily: "claude", at: ago(40) })];
    expect(kinds(await detect(same))).toEqual(["review-unanswered"]);
    const before = mergeReady(ago(130), check);
    expect(kinds(await detect(before))).toEqual(["review-unanswered"]);
  });

  it.fails("CANDIDATE-U-STALL-008: ready without a request is reported with its lane", async () => {
    const labeled = pr({ readyAt: ago(15), labels: ["lane:codex"] });
    const items = await detect(input({ prs: [labeled] }));
    expect(brief(items)).toEqual([
      {
        kind: "ready-no-request",
        subject: "pr#301",
        lane: "codex",
        elapsedMin: 15,
        thresholdMin: 15,
        status: "stalled",
      },
    ]);
    expect(items[0]?.startedAt).toBe(ago(15));
    const unlabeled = await detect(input({ prs: [pr({ readyAt: ago(15) })] }));
    expect(brief(unlabeled)).toEqual([
      {
        kind: "ready-no-request",
        subject: "pr#301",
        lane: "unassigned",
        elapsedMin: 15,
        thresholdMin: 15,
        status: "stalled",
      },
    ]);
  });

  it.fails("CANDIDATE-U-STALL-009: ready-no-request boundary and start time", async () => {
    const run = (overrides: Partial<FixturePr>, requests: FixtureRequest[] = []) =>
      detect(input({ prs: [pr(overrides)], reviewRequests: requests }));
    expect(await run({ readyAt: ago(14, 59) })).toEqual([]);
    expect(await run({ isDraft: true, readyAt: ago(60) })).toEqual([]);
    const fresh = await run({ readyAt: ago(20), createdAt: ago(20) });
    expect(brief(fresh)).toEqual([
      expect.objectContaining({ kind: "ready-no-request", elapsedMin: 20 }),
    ]);
    expect(await run({ readyAt: ago(5), createdAt: ago(60) })).toEqual([]);
    const past = [request({ exactHead: "H0", requestedAt: ago(200) })];
    const other = await run({ readyAt: ago(60) }, past);
    expect(kinds(other)).not.toContain("ready-no-request");
  });

  it.fails("CANDIDATE-U-STALL-021: only the current request of a head counts", async () => {
    const build = (requests: FixtureRequest[], receipts: ReturnType<typeof receipt>[]) =>
      input({
        prs: [pr({ requiredChecks: { headSha: "H1", allSuccess: true, completedAt: ago(30) } })],
        reviewRequests: requests,
        reviewReceipts: receipts,
        thresholds: PROVISIONAL,
      });
    const run = async (requests: FixtureRequest[], receipts: ReturnType<typeof receipt>[]) => {
      const items = await detect(build(requests, receipts));
      // 依頼・受領の配列の順を逆にしても同じ結果になる。
      const reversed = build([...requests].reverse(), [...receipts].reverse());
      expect(await detect(reversed)).toEqual(items);
      return items;
    };
    const r1 = (min: number) => request({ requestedAt: ago(min) });
    const r2 = (min: number) =>
      request({ memoryId: "m2", reviewRevision: "r2", requestedAt: ago(min) });
    const r1Pass = (min: number) => receipt({ at: ago(min) });
    const r2Pass = (min: number) => receipt({ memoryId: "m2", reviewRevision: "r2", at: ago(min) });
    // (i) r1 は失効し、r2 の有効な PASS だけが merge-waiting の根拠になる。
    const i = await run([r1(120), r2(90)], [r2Pass(60)]);
    expect(brief(i)).toEqual([
      expect.objectContaining({ kind: "merge-waiting", elapsedMin: 30, thresholdMin: 30 }),
    ]);
    // (ii) r1 の PASS では何も解消しない。r2 の未応答だけが出る。
    const ii = await run([r1(120), r2(90)], [r1Pass(100)]);
    expect(brief(ii)).toEqual([
      expect.objectContaining({ kind: "review-unanswered", elapsedMin: 90 }),
    ]);
    expect(ii[0]?.startedAt).toBe(ago(90));
    // (iii) r2 が 61 分前。
    const iii = await run([r1(120), r2(61)], [r1Pass(100)]);
    expect(brief(iii)).toEqual([
      expect.objectContaining({ kind: "review-unanswered", elapsedMin: 61 }),
    ]);
    // (iv) 同時刻の同点は reviewRevision の辞書順で r2 が現行。r1 に有効な PASS があっても r2 が選ばれる。
    const iv = await run([r1(90), r2(90)], [r1Pass(60)]);
    expect(brief(iv)).toEqual([
      expect.objectContaining({ kind: "review-unanswered", elapsedMin: 90 }),
    ]);
    // (v) r2 は 30 分でしきい値未満。r1 の分は出ない。
    expect(await run([r1(120), r2(30)], [])).toEqual([]);
  });
});
