import {
  ago,
  comment,
  type FixturePr,
  input,
  pr,
  receipt,
  request,
} from "./stall-detection-fixture.ts";

/** 仮の値 (#1465) を既定に頼らず明示する。 */
export const PROVISIONAL = { mergeWaitMin: 30, laneRequestMin: 30 };

/** 006 の merge 待ちの基準。現行の依頼に有効な PASS があり、check が成功している。 */
export function mergeReady(passAt: string, checkAt: string, extra: Partial<FixturePr> = {}) {
  return input({
    prs: [
      pr({
        requiredChecks: { headSha: "H1", allSuccess: true, completedAt: checkAt },
        ...extra,
      }),
    ],
    reviewRequests: [request({ requestedAt: ago(120) })],
    reviewReceipts: [receipt({ at: passAt })],
    thresholds: PROVISIONAL,
  });
}

export function laneRequestPr(number: number, createdAt: string, to = "codex") {
  return pr({ number, comments: [comment(`お願い\nlane-request: to=${to}\n`, createdAt)] });
}

/** 5 種を 1 つずつと、同種別 (ready-no-request) の 45m / 90m / 90m を含む入力。016 と 019 で使う。 */
export function allKinds() {
  const readyOnly = (number: number, min: number) => pr({ number, readyAt: ago(min) });
  return input({
    prs: [
      readyOnly(310, 45),
      readyOnly(305, 90),
      readyOnly(301, 90),
      pr({ number: 320, headSha: "H2", headChangedAt: ago(5) }),
      pr({ number: 321 }),
      pr({
        number: 322,
        requiredChecks: { headSha: "H1", allSuccess: true, completedAt: ago(35) },
      }),
      laneRequestPr(323, ago(40)),
    ],
    reviewRequests: [
      request({ pr: 320, memoryId: "m20", exactHead: "H1", requestedAt: ago(90) }),
      request({ pr: 321, memoryId: "m21", requestedAt: ago(70) }),
      request({ pr: 322, memoryId: "m22", requestedAt: ago(120) }),
    ],
    reviewReceipts: [receipt({ pr: 322, memoryId: "m22", at: ago(40) })],
    thresholds: PROVISIONAL,
  });
}
