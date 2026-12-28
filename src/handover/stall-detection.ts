/**
 * 滞留の検出 (UTV4-FR-083 / UTV4-AC-099、Issue #2073)。
 * 契約は dev/docs/design/harness/L6-function-design/stall-detection.md (§3〜§7)。
 *
 * `detectStalls` は純粋関数である。GitHub と repo の記録だけを入力にし、fs・network・時計を読まない
 * (現在時刻は `nowMs` で受け取る)。状態を持たず、毎回入力から導く。
 */
import type { ReviewReceipt, ReviewRequest } from "../feedback/review-dispatch.ts";
import { DEFAULT_REVIEW_DISPATCH_SLA } from "../feedback/review-dispatch.ts";
import {
  isReceiptAcceptedForRequest,
  parseZonedTimestamp,
} from "../feedback/review-receipt-match.ts";

/** L6 §4: 仮の値 (#1465 で確定する)。注入できるよう名前付きの定数にする。 */
export const STALL_MERGE_WAIT_MIN = 30;
export const STALL_LANE_REQUEST_MIN = 30;
const STALL_HEAD_MISMATCH_MIN = 0;
const STALL_READY_NO_REQUEST_MIN = 15;

const MS_PER_MIN = 60_000;
const DO_NOT_MERGE_LABEL = "do-not-merge";
const LANE_LABEL_PATTERN = /^lane:([a-z][a-z0-9-]*)$/;
const LANE_REQUEST_PATTERN = /^lane-request: to=([a-z][a-z0-9-]*)$/;
// 行頭 3 桁までの空白に続く、同じ文字 (` か ~) 3 つ以上の並び。続きは info 文字列か空白。
const FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const LANE_REPLY_PATTERN = /^lane-reply: from=([a-z][a-z0-9-]*)$/;
export interface StallComment {
  author: string;
  createdAt: string;
  updatedAt?: string;
  body: string;
}

export interface StallPr {
  number: number;
  state: "OPEN" | "MERGED" | "CLOSED";
  isDraft: boolean;
  headSha: string;
  headChangedAt: string | null;
  createdAt: string;
  readyAt: string;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  labels: string[];
  requiredChecks: { headSha: string; allSuccess: boolean; completedAt: string | null };
  comments: StallComment[];
}

export interface StallIssue {
  number: number;
  state: "OPEN" | "CLOSED";
  comments: StallComment[];
}

/** `reviewUnansweredMin` は受け付けない (DEFAULT_REVIEW_DISPATCH_SLA.verdictMinutes に従う)。 */
export interface StallThresholds {
  headMismatchMin?: number;
  mergeWaitMin?: number;
  readyNoRequestMin?: number;
  laneRequestMin?: number;
}

export interface StallInput {
  prs: StallPr[];
  reviewRequests: ReviewRequest[];
  reviewReceipts: ReviewReceipt[];
  issues: StallIssue[];
  thresholds?: StallThresholds;
}

export type StallKind =
  | "head-mismatch"
  | "review-unanswered"
  | "merge-waiting"
  | "lane-unanswered"
  | "ready-no-request";

export interface StallItem {
  kind: StallKind;
  subject: { type: "pr" | "issue"; number: number };
  lane: string;
  startedAt: string;
  elapsedMin: number;
  thresholdMin: number;
  status: "stalled" | "data_incomplete";
}

const KIND_ORDER: StallKind[] = [
  "head-mismatch",
  "review-unanswered",
  "merge-waiting",
  "lane-unanswered",
  "ready-no-request",
];

/** timezone 明示の ISO 時刻だけを読む。欠落・不正は undefined。 */
function parseTime(value: unknown): number | undefined {
  return parseZonedTimestamp(value);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * 依頼元 family の反対側が review の担当 lane。live-review-projection の oppositeReviewProvider と
 * 同じ対応だが、その module は fs を import するため、純粋関数の module からは参照しない。
 */
function laneOf(family: unknown): string {
  return family === "codex" ? "claude" : family === "claude" ? "codex" : "unassigned";
}

interface Subject {
  type: "pr" | "issue";
  number: number;
}

/**
 * 起点と経過から 1 項目を作る。起点が欠けている・未来のときは data_incomplete で落とさず出す。
 * 経過 >= しきい値のときだけ stalled として出す。しきい値に満たなければ undefined。
 */
interface ItemSpec {
  kind: StallKind;
  subject: Subject;
  lane: string;
  startMs: number | undefined;
  thresholdMin: number;
}

function makeItem(spec: ItemSpec, nowMs: number): StallItem | undefined {
  const { kind, subject, lane, startMs, thresholdMin } = spec;
  if (startMs === undefined || !Number.isFinite(nowMs) || startMs > nowMs) {
    return {
      kind,
      subject,
      lane,
      startedAt: "",
      elapsedMin: 0,
      thresholdMin,
      status: "data_incomplete",
    };
  }
  const elapsedMs = nowMs - startMs;
  if (elapsedMs < thresholdMin * MS_PER_MIN) return undefined;
  return {
    kind,
    subject,
    lane,
    startedAt: new Date(startMs).toISOString(),
    elapsedMin: Math.floor(elapsedMs / MS_PER_MIN),
    thresholdMin,
    status: "stalled",
  };
}

/** requestedAt の遅い順 → reviewRevision の降順 → memoryId の降順。先頭が現行の依頼。 */
function compareRequestsNewestFirst(left: ReviewRequest, right: ReviewRequest): number {
  const leftAt = parseTime(left.requestedAt) ?? Number.NEGATIVE_INFINITY;
  const rightAt = parseTime(right.requestedAt) ?? Number.NEGATIVE_INFINITY;
  if (leftAt !== rightAt) return leftAt < rightAt ? 1 : -1;
  return (
    compareText(right.reviewRevision, left.reviewRevision) ||
    compareText(right.memoryId, left.memoryId)
  );
}

/**
 * L6 §4 注: 受領の対応づけ (識別の一致・別 family・依頼以後・現在以前) は review-dispatch と同じ条件の
 * `review-receipt-match.ts` の `isReceiptAcceptedForRequest` を共有し、ここでは kind = verdict の絞り込みと並べ替えだけを持つ。
 * `analyzeReviewDispatch` 全体は 40 桁 head や FLAG の blockingFindings を要求し、凍結済みの oracle の
 * 入力 (head `H1`、findings 無しの FLAG) と合わないため呼ばない。
 */
function validVerdicts(
  request: ReviewRequest,
  receipts: ReviewReceipt[],
  nowMs: number,
): ReviewReceipt[] {
  return receipts
    .filter(
      (receipt) =>
        receipt.kind === "verdict" && isReceiptAcceptedForRequest(request, receipt, nowMs),
    )
    .sort(
      (left, right) =>
        (parseTime(right.at) ?? 0) - (parseTime(left.at) ?? 0) ||
        compareText(String(left.verdict), String(right.verdict)),
    );
}

function canMerge(pr: StallPr): boolean {
  return (
    !pr.isDraft &&
    pr.mergeable !== "CONFLICTING" &&
    !pr.labels.includes(DO_NOT_MERGE_LABEL) &&
    pr.requiredChecks.headSha === pr.headSha &&
    pr.requiredChecks.allSuccess
  );
}

interface ResolvedThresholds {
  headMismatchMin: number;
  mergeWaitMin: number;
  readyNoRequestMin: number;
  laneRequestMin: number;
}

function resolveThresholds(thresholds: StallThresholds | undefined): ResolvedThresholds {
  return {
    headMismatchMin: thresholds?.headMismatchMin ?? STALL_HEAD_MISMATCH_MIN,
    mergeWaitMin: thresholds?.mergeWaitMin ?? STALL_MERGE_WAIT_MIN,
    readyNoRequestMin: thresholds?.readyNoRequestMin ?? STALL_READY_NO_REQUEST_MIN,
    laneRequestMin: thresholds?.laneRequestMin ?? STALL_LANE_REQUEST_MIN,
  };
}

interface ReviewScope {
  requests: ReviewRequest[];
  receipts: ReviewReceipt[];
  limits: ResolvedThresholds;
}

function reviewStalls(
  pr: StallPr,
  scope: ReviewScope,
  nowMs: number,
): Array<StallItem | undefined> {
  const { requests, receipts, limits } = scope;
  const subject: Subject = { type: "pr", number: pr.number };
  const stale = requests.filter((request) => request.exactHead !== pr.headSha);
  const current = requests
    .filter((request) => request.exactHead === pr.headSha)
    .sort(compareRequestsNewestFirst)[0];
  if (current === undefined) {
    const staleReceipt = receipts.some(
      (receipt) => receipt.kind === "verdict" && receipt.head !== pr.headSha,
    );
    if (stale.length === 0 && !staleReceipt) return [];
    const author = [...stale].sort(compareRequestsNewestFirst)[0]?.authorFamily;
    const lane = author === undefined ? "unassigned" : String(author);
    return [
      makeItem(
        {
          kind: "head-mismatch",
          subject,
          lane,
          startMs: parseTime(pr.headChangedAt),
          thresholdMin: limits.headMismatchMin,
        },
        nowMs,
      ),
    ];
  }
  const verdict = validVerdicts(current, receipts, nowMs)[0];
  if (verdict === undefined) {
    const lane = laneOf(current.authorFamily);
    const threshold = DEFAULT_REVIEW_DISPATCH_SLA.verdictMinutes;
    return [
      makeItem(
        {
          kind: "review-unanswered",
          subject,
          lane,
          startMs: parseTime(current.requestedAt),
          thresholdMin: threshold,
        },
        nowMs,
      ),
    ];
  }
  if (verdict.verdict !== "PASS" || !canMerge(pr)) return [];
  const passedAt = parseTime(verdict.at);
  const checkedAt = parseTime(pr.requiredChecks.completedAt);
  const start =
    passedAt === undefined || checkedAt === undefined ? undefined : Math.max(passedAt, checkedAt);
  const spec: ItemSpec = {
    kind: "merge-waiting",
    subject,
    lane: "control",
    startMs: start,
    thresholdMin: limits.mergeWaitMin,
  };
  return [makeItem(spec, nowMs)];
}

function readyLane(pr: StallPr): string {
  for (const label of [...pr.labels].sort(compareText)) {
    const match = LANE_LABEL_PATTERN.exec(label);
    if (match?.[1]) return match[1];
  }
  return "unassigned";
}

interface Mark {
  kind: "request" | "reply";
  lane: string;
  at: number | undefined;
}

/** 行全体が印の形に一致する行だけを読む。引用行と code fence の中は読まない。 */
function marksOf(comments: StallComment[]): Mark[] {
  const marks: Mark[] = [];
  for (const entry of comments) {
    let fence: { char: string; length: number } | undefined;
    for (const rawLine of String(entry.body).split("\n")) {
      const line = rawLine.replace(/\r$/, "");
      const marker = FENCE_PATTERN.exec(line);
      if (fence === undefined) {
        if (marker?.[1]) {
          fence = { char: marker[1].charAt(0), length: marker[1].length };
          continue;
        }
      } else {
        const closes =
          marker?.[1] !== undefined &&
          marker[1].charAt(0) === fence.char &&
          marker[1].length >= fence.length &&
          marker[2]?.trim() === "";
        if (closes) fence = undefined;
        continue;
      }
      const request = LANE_REQUEST_PATTERN.exec(line);
      if (request?.[1])
        marks.push({ kind: "request", lane: request[1], at: parseTime(entry.createdAt) });
      const reply = LANE_REPLY_PATTERN.exec(line);
      if (reply?.[1]) marks.push({ kind: "reply", lane: reply[1], at: parseTime(entry.createdAt) });
    }
  }
  return marks;
}

interface LaneWindow {
  limitMin: number;
  nowMs: number;
}

function laneStalls(
  subject: Subject,
  comments: StallComment[],
  window: LaneWindow,
): Array<StallItem | undefined> {
  const marks = marksOf(comments);
  const lanes = [...new Set(marks.filter((mark) => mark.kind === "request").map((m) => m.lane))];
  const items: Array<StallItem | undefined> = [];
  for (const lane of lanes.sort(compareText)) {
    const replies = marks.filter((mark) => mark.kind === "reply" && mark.lane === lane);
    const unresolved = marks.filter(
      (mark) =>
        mark.kind === "request" &&
        mark.lane === lane &&
        !replies.some(
          (reply) => reply.at !== undefined && mark.at !== undefined && reply.at > mark.at,
        ),
    );
    if (unresolved.length === 0) continue;
    const unknown = unresolved.some((mark) => mark.at === undefined);
    const earliest = Math.min(...unresolved.map((mark) => mark.at ?? Number.POSITIVE_INFINITY));
    const spec: ItemSpec = {
      kind: "lane-unanswered",
      subject,
      lane,
      startMs: unknown ? undefined : earliest,
      thresholdMin: window.limitMin,
    };
    items.push(makeItem(spec, window.nowMs));
  }
  return items;
}

function compareItems(left: StallItem, right: StallItem): number {
  return (
    KIND_ORDER.indexOf(left.kind) - KIND_ORDER.indexOf(right.kind) ||
    right.elapsedMin - left.elapsedMin ||
    left.subject.number - right.subject.number ||
    (left.subject.type === right.subject.type ? 0 : left.subject.type === "pr" ? -1 : 1) ||
    compareText(left.lane, right.lane)
  );
}

/** L6 §3〜§7。入力と現在時刻 (ms) だけから、止まっている項目の一覧を決定的に導く。 */
export function detectStalls(input: StallInput, nowMs: number): StallItem[] {
  const limits = resolveThresholds(input.thresholds);
  const laneWindow: LaneWindow = { limitMin: limits.laneRequestMin, nowMs };
  const found: Array<StallItem | undefined> = [];
  for (const pr of input.prs) {
    const subject: Subject = { type: "pr", number: pr.number };
    if (pr.state !== "OPEN") continue;
    const requests = input.reviewRequests.filter((request) => request.pr === pr.number);
    const receipts = input.reviewReceipts.filter((receipt) => receipt.pr === pr.number);
    const review = reviewStalls(pr, { requests, receipts, limits }, nowMs);
    found.push(...review);
    if (requests.length === 0 && !pr.isDraft) {
      const spec: ItemSpec = {
        kind: "ready-no-request",
        subject,
        lane: readyLane(pr),
        startMs: parseTime(pr.readyAt),
        thresholdMin: limits.readyNoRequestMin,
      };
      found.push(makeItem(spec, nowMs));
    }
    found.push(...laneStalls(subject, pr.comments, laneWindow));
  }
  for (const issue of input.issues) {
    if (issue.state !== "OPEN") continue;
    const subject: Subject = { type: "issue", number: issue.number };
    found.push(...laneStalls(subject, issue.comments, laneWindow));
  }
  return found.filter((item): item is StallItem => item !== undefined).sort(compareItems);
}

/** L6 §7: 1 項目 1 行。種別、対象、lane、経過 (分) を含める。表示だけで検出の規則を持たない。 */
export function formatStallLines(items: StallItem[]): string[] {
  return items.map((item) => {
    const target = `${item.subject.type === "pr" ? "PR" : "Issue"} #${item.subject.number}`;
    const incomplete = item.status === "data_incomplete" ? " data_incomplete" : "";
    return `stall: ${item.kind} ${target} lane=${item.lane} ${item.elapsedMin}m${incomplete}`;
  });
}
