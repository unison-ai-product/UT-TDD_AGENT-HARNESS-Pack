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
import { describe, expect, it } from "vitest";
import {
  ago,
  brief,
  comment,
  detect,
  type FixturePr,
  input,
  kinds,
  pr,
  receipt,
  request,
} from "./support/stall-detection-fixture.ts";
import {
  allKinds,
  laneRequestPr,
  mergeReady,
  PROVISIONAL,
} from "./support/stall-detection-scenarios.ts";

describe("Issue #2073 Red: stall detection, lane requests and ordering (FR-083)", () => {
  it.fails("CANDIDATE-U-STALL-010: unanswered lane request on a PR or an issue", async () => {
    const value = input({ prs: [laneRequestPr(302, ago(30))], thresholds: PROVISIONAL });
    const items = await detect(value);
    expect(brief(items)).toEqual([
      {
        kind: "lane-unanswered",
        subject: "pr#302",
        lane: "codex",
        elapsedMin: 30,
        thresholdMin: 30,
        status: "stalled",
      },
    ]);
    expect(items[0]?.startedAt).toBe(ago(30));
    const issue = {
      number: 50,
      state: "OPEN" as const,
      comments: [comment("lane-request: to=codex", ago(30))],
    };
    const onIssue = await detect(input({ issues: [issue], thresholds: PROVISIONAL }));
    expect(brief(onIssue)).toEqual([
      {
        kind: "lane-unanswered",
        subject: "issue#50",
        lane: "codex",
        elapsedMin: 30,
        thresholdMin: 30,
        status: "stalled",
      },
    ]);
    expect(onIssue[0]?.startedAt).toBe(ago(30));
  });

  it.fails("CANDIDATE-U-STALL-011: below the threshold is not reported", async () => {
    const both = input({
      prs: [laneRequestPr(302, ago(30)), laneRequestPr(303, ago(29, 59), "claude")],
      thresholds: PROVISIONAL,
    });
    const expected302 = {
      kind: "lane-unanswered",
      subject: "pr#302",
      lane: "codex",
      elapsedMin: 30,
      thresholdMin: 30,
      status: "stalled",
    };
    expect(brief(await detect(both))).toEqual([expected302]);
    both.prs[1] = laneRequestPr(303, ago(30), "claude");
    expect(brief(await detect(both))).toEqual([
      expected302,
      { ...expected302, subject: "pr#303", lane: "claude" },
    ]);
  });

  it.fails("CANDIDATE-U-STALL-012: a reply resolves earlier requests", async () => {
    const run = (comments: ReturnType<typeof comment>[]) =>
      detect(input({ prs: [pr({ number: 302, comments })], thresholds: PROVISIONAL }));
    const ask = (min: number) => comment("lane-request: to=codex", ago(min));
    const reply = (min: number, lane = "codex") =>
      comment(`lane-reply: from=${lane}`, ago(min), lane);
    expect(await run([ask(30), reply(5)])).toEqual([]);
    expect(kinds(await run([ask(30), reply(40)]))).toEqual(["lane-unanswered"]);
    expect(kinds(await run([ask(30), reply(5, "claude")]))).toEqual(["lane-unanswered"]);
    expect(await run([ask(50), ask(30), reply(5)])).toEqual([]);
    const later = await run([ask(90), reply(60), ask(30)]);
    expect(brief(later)).toEqual([
      expect.objectContaining({ kind: "lane-unanswered", lane: "codex", elapsedMin: 30 }),
    ]);
  });

  it.fails("CANDIDATE-U-STALL-013: a resolved item disappears and no state is kept", async () => {
    const stalled = input({ prs: [pr()], reviewRequests: [request()] });
    expect(kinds(await detect(stalled))).toEqual(["review-unanswered"]);
    const answered = { ...stalled, reviewReceipts: [receipt()] };
    expect(await detect(answered)).toEqual([]);
    expect(kinds(await detect(stalled))).toEqual(["review-unanswered"]);

    const waiting = mergeReady(ago(40), ago(30));
    expect(kinds(await detect(waiting))).toEqual(["merge-waiting"]);
    const merged = mergeReady(ago(40), ago(30), { state: "MERGED" });
    expect(await detect(merged)).toEqual([]);
    expect(kinds(await detect(waiting))).toEqual(["merge-waiting"]);

    const ready = input({ prs: [pr({ readyAt: ago(15) })] });
    expect(kinds(await detect(ready))).toEqual(["ready-no-request"]);
    const requested = { ...ready, reviewRequests: [request({ requestedAt: ago(1) })] };
    expect(await detect(requested)).toEqual([]);
    expect(kinds(await detect(ready))).toEqual(["ready-no-request"]);
  });

  it.fails("CANDIDATE-U-STALL-014: only whole-line marks of open items count", async () => {
    const run = (body: string, overrides: Partial<FixturePr> = {}) =>
      detect(
        input({
          prs: [pr({ number: 302, comments: [comment(body, ago(60))], ...overrides })],
          thresholds: PROVISIONAL,
        }),
      );
    // 陽性対照: 正しい印は読まれる。
    expect(kinds(await run("lane-request: to=codex"))).toEqual(["lane-unanswered"]);
    expect(await run("> lane-request: to=codex")).toEqual([]);
    expect(await run("```\nlane-request: to=codex\n```")).toEqual([]);
    expect(await run("please lane-request: to=codex")).toEqual([]);
    expect(await run("lane-request: to=Codex")).toEqual([]);
    const edited = { ...comment("lane-request: to=codex", ago(10)), updatedAt: ago(40) };
    const editedInput = input({
      prs: [pr({ number: 302, comments: [edited] })],
      thresholds: PROVISIONAL,
    });
    expect(await detect(editedInput)).toEqual([]);
    const closedIssue = {
      number: 50,
      state: "CLOSED" as const,
      comments: [comment("lane-request: to=codex", ago(60))],
    };
    expect(await detect(input({ issues: [closedIssue], thresholds: PROVISIONAL }))).toEqual([]);
    expect(await run("lane-request: to=codex", { state: "CLOSED" })).toEqual([]);
  });

  it.fails("CANDIDATE-U-STALL-015: bad timestamps become data_incomplete items", async () => {
    const missing = { ...request({ pr: 301 }), requestedAt: undefined };
    const future = request({ pr: 302, memoryId: "m2", requestedAt: ago(-5) });
    const value = input({
      prs: [
        pr({ number: 301 }),
        pr({ number: 302 }),
        pr({ number: 303, readyAt: "not-a-date" }),
        pr({ number: 305 }),
      ],
      reviewRequests: [
        missing as never,
        future,
        request({ pr: 305, memoryId: "m5", requestedAt: ago(61) }),
      ],
    });
    const items = brief(await detect(value));
    const incomplete = { elapsedMin: 0, status: "data_incomplete" };
    expect(items).toEqual([
      {
        kind: "review-unanswered",
        subject: "pr#305",
        lane: "codex",
        elapsedMin: 61,
        thresholdMin: 60,
        status: "stalled",
      },
      {
        kind: "review-unanswered",
        subject: "pr#301",
        lane: "codex",
        thresholdMin: 60,
        ...incomplete,
      },
      {
        kind: "review-unanswered",
        subject: "pr#302",
        lane: "codex",
        thresholdMin: 60,
        ...incomplete,
      },
      {
        kind: "ready-no-request",
        subject: "pr#303",
        lane: "unassigned",
        thresholdMin: 15,
        ...incomplete,
      },
    ]);
  });

  it.fails("CANDIDATE-U-STALL-016: order is deterministic", async () => {
    const value = allKinds();
    const first = await detect(value);
    expect(brief(first).map((item) => `${item.kind}:${item.subject}`)).toEqual([
      "head-mismatch:pr#320",
      "review-unanswered:pr#321",
      "merge-waiting:pr#322",
      "lane-unanswered:pr#323",
      "ready-no-request:pr#301",
      "ready-no-request:pr#305",
      "ready-no-request:pr#310",
    ]);
    expect(await detect(value)).toEqual(first);
    const reversed = input({
      prs: [...value.prs].reverse(),
      reviewRequests: [...value.reviewRequests].reverse(),
      reviewReceipts: [...value.reviewReceipts].reverse(),
      thresholds: PROVISIONAL,
    });
    expect(await detect(reversed)).toEqual(first);
  });

  it.fails("CANDIDATE-U-STALL-017: injected thresholds apply", async () => {
    const wider = { mergeWaitMin: 45, laneRequestMin: 45 };
    const merge = mergeReady(ago(60), ago(30));
    merge.thresholds = wider;
    expect(await detect(merge)).toEqual([]);
    const long = mergeReady(ago(80), ago(45));
    long.thresholds = wider;
    expect(brief(await detect(long))).toEqual([
      expect.objectContaining({ kind: "merge-waiting", elapsedMin: 45, thresholdMin: 45 }),
    ]);
    const lane = input({ prs: [laneRequestPr(302, ago(30))], thresholds: wider });
    expect(await detect(lane)).toEqual([]);
    lane.prs = [laneRequestPr(302, ago(45))];
    expect(brief(await detect(lane))).toEqual([
      expect.objectContaining({ kind: "lane-unanswered", elapsedMin: 45, thresholdMin: 45 }),
    ]);
  });
});
