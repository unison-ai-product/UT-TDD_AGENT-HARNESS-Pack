/**
 * 受領が review 依頼に対する受領として受け入れられるかの、純粋な対応づけ判定。
 * review-dispatch.ts の `analyzeRequest` と、滞留の検出 (src/handover/stall-detection.ts) が共有する
 * 条件 (識別の一致・別 family・依頼以後・現在以前) と、時刻の読み方。
 * 受領の中身 (kind、verdict、blockingFindings) の検証はここでは行わない。
 */
import { isIndependentReviewer } from "../shared/review-family.ts";
import type { ReviewReceipt, ReviewRequest } from "./review-dispatch.ts";

export { pickReviewAuthorship } from "../shared/review-family.ts";

const EXPLICIT_ZONE_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/;

/**
 * timezone 明示の ISO 時刻だけを読む (review-dispatch.ts の parseExplicitZoneTimestamp と同じ検証。
 * 存在しない日付や時刻・offset は Date.parse に正規化させず拒否する)。欠落・不正は undefined。
 */
export function parseZonedTimestamp(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match = EXPLICIT_ZONE_TIMESTAMP_PATTERN.exec(value);
  if (match == null) return undefined;
  const [, year, month, day, hour, minute, second, , zone] = match;
  const monthValue = Number(month);
  const daysInMonth = new Date(Date.UTC(Number(year), monthValue, 0)).getUTCDate();
  const valid =
    monthValue >= 1 &&
    monthValue <= 12 &&
    Number(day) >= 1 &&
    Number(day) <= daysInMonth &&
    Number(hour) <= 23 &&
    Number(minute) <= 59 &&
    Number(second) <= 59;
  if (!valid) return undefined;
  if (zone !== "Z") {
    const [offsetHour, offsetMinute] = zone.slice(1).split(":").map(Number);
    if ((offsetHour ?? 0) > 23 || (offsetMinute ?? 0) > 59) return undefined;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** 受領が依頼の識別 (memoryId・pr・head・reviewRevision) に一致するか。 */
export function receiptMatchesRequestIdentity(
  request: ReviewRequest,
  receipt: ReviewReceipt,
): boolean {
  return (
    receipt.memoryId === request.memoryId &&
    receipt.pr === request.pr &&
    receipt.head === request.exactHead &&
    receipt.reviewRevision === request.reviewRevision
  );
}

/** 識別が一致し、依頼と別 family で、受領時刻が (依頼時刻 以上、nowMs 以下) にある。 */
export function isReceiptAcceptedForRequest(
  request: ReviewRequest,
  receipt: ReviewReceipt,
  nowMs: number,
): boolean {
  const requestedAt = parseZonedTimestamp(request.requestedAt);
  const receiptAt = parseZonedTimestamp(receipt.at);
  return (
    receiptMatchesRequestIdentity(request, receipt) &&
    isIndependentReviewer(request, receipt.reviewerFamily) &&
    requestedAt !== undefined &&
    receiptAt !== undefined &&
    receiptAt >= requestedAt &&
    Number.isFinite(nowMs) &&
    receiptAt <= nowMs
  );
}

function timestampContentKey(value: string): string {
  const instant = parseZonedTimestamp(value);
  return instant == null ? `invalid:${value}` : `instant:${instant}`;
}

export function requestContentKey(request: ReviewRequest): string {
  return JSON.stringify([
    request.memoryId,
    request.pr,
    request.exactHead,
    request.reviewRevision,
    request.authorFamily,
    ...(request.coAuthorFamilies ? [request.coAuthorFamilies] : []),
  ]);
}

export function receiptContentKey(receipt: ReviewReceipt): string {
  return JSON.stringify([
    receipt.memoryId,
    receipt.pr,
    receipt.head,
    receipt.reviewRevision,
    receipt.reviewerFamily,
    receipt.kind,
    receipt.verdict ?? null,
    receipt.refactorJudgement ?? null,
    receipt.blockingFindings ?? null,
    timestampContentKey(receipt.at),
  ]);
}

export function dispatchVerdictFields(verdictReceipt: ReviewReceipt | undefined) {
  return {
    verdict: verdictReceipt?.verdict,
    ...(verdictReceipt?.refactorJudgement !== undefined
      ? { refactorJudgement: verdictReceipt.refactorJudgement }
      : {}),
  };
}
