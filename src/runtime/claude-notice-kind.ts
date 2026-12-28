/**
 * 通知の種類 noticeKind (action / status) の純粋関数 (Pack#46、issue #1062)。
 * 契約: dev/docs/design/harness/L6-function-design/notification-kind.md §1 / §3 / §4。
 * oracle: CANDIDATE-U-NOTIFKIND-001〜015。ファイルは読まない (I/O は claude-status-notice.ts)。
 */

export type NoticeKind = "action" | "status";

export const NOTICE_KINDS: readonly NoticeKind[] = ["action", "status"];
export const STATUS_EXPIRY_MS = 24 * 60 * 60 * 1_000;
export const STATUS_PIGGYBACK_MAX = 5;
export const STATUS_LINE_BODY_MAX_CHARS = 200;
export const STATUS_TERMINAL_REASONS = ["status_superseded", "status_expired"] as const;

/** resolveNoticeKind が読む entry の形。decode 済みの任意の entry を受ける。 */
export interface NoticeKindSubject {
  readonly purpose?: unknown;
  readonly noticeKind?: unknown;
  readonly target?: unknown;
}

export interface StatusSubject extends NoticeKindSubject {
  readonly id: string;
  readonly createdAt: string;
  readonly body: string;
  readonly projectId?: string;
  readonly producer?: { readonly provider: string; readonly sessionId: string };
}

function isLaneTarget(target: unknown): boolean {
  return (
    typeof target === "object" &&
    target !== null &&
    (target as { scope?: unknown }).scope === "lane" &&
    (target as { provider?: unknown }).provider === "claude"
  );
}

/** key の無い・不明な値は action (fail-closed)。status は lane 宛ての memory 通知だけ。例外を投げない。 */
export function resolveNoticeKind(entry: NoticeKindSubject): NoticeKind {
  if (entry.noticeKind !== "status") return "action";
  if (entry.purpose === "review") return "action";
  return isLaneTarget(entry.target) ? "status" : "action";
}

/** key があるのに action / status 以外 (不明値)。key なしは不明ではない。 */
export function hasUnknownNoticeKind(entry: NoticeKindSubject): boolean {
  return (
    Object.hasOwn(entry, "noticeKind") &&
    entry.noticeKind !== "action" &&
    entry.noticeKind !== "status"
  );
}

/** exact-key 検査用。noticeKind は「持つ / 持たない」の 2 通りを許す省略可能 key (§2)。 */
export function omitNoticeKind(value: Record<string, unknown>): Record<string, unknown> {
  const { noticeKind: _omitted, ...rest } = value;
  return rest;
}

/** createdAt を epoch で比較する (タイムゾーン表記が違っても時刻順)。読めない値は文字列比較へ退く。同時刻は id。 */
export function byCreatedAt(
  left: { createdAt: string; id: string },
  right: { createdAt: string; id: string },
): number {
  const l = Date.parse(left.createdAt);
  const r = Date.parse(right.createdAt);
  const byTime =
    Number.isNaN(l) || Number.isNaN(r) ? left.createdAt.localeCompare(right.createdAt) : l - r;
  return byTime || left.id.localeCompare(right.id);
}

/** 提示行へ出してはならない語 (処理の指示・error 表現。L6 §6 の renderStatusLine invariant)。 */
const STATUS_FORBIDDEN_WORDS = /再確認して処理(してください)?|error|blocking/gi;

/** Stop hook が配送してよい entry。action だけを createdAt 昇順で返す。 */
export function selectStopDeliverable<
  T extends NoticeKindSubject & { createdAt: string; id: string },
>(entries: readonly T[], onUnknownKind?: (entry: T) => void): T[] {
  const picked: T[] = [];
  for (const entry of entries) {
    if (hasUnknownNoticeKind(entry)) onUnknownKind?.(entry);
    if (resolveNoticeKind(entry) === "action") picked.push(entry);
  }
  return picked.sort(byCreatedAt);
}

/** 畳み込みの鍵: (projectId, destination, producer.provider, producer.sessionId)。 */
export function statusCollapseKey(entry: StatusSubject): string {
  const target = entry.target as { scope?: string; provider?: string; role?: string };
  return JSON.stringify([
    entry.projectId ?? "",
    [target?.scope ?? "", target?.provider ?? "", target?.role ?? ""],
    entry.producer?.provider ?? "",
    entry.producer?.sessionId ?? "",
  ]);
}

/** status だけを鍵ごとに最新 1 件へ畳む。同時刻は id が大きい方を残す。入力順に依らない。 */
export function collapseStatusEntries<T extends StatusSubject>(
  entries: readonly T[],
): { keep: T[]; superseded: { entry: T; supersededBy: string }[] } {
  const groups = new Map<string, T[]>();
  for (const entry of entries) {
    if (resolveNoticeKind(entry) !== "status") continue;
    const key = statusCollapseKey(entry);
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  const keep: T[] = [];
  const superseded: { entry: T; supersededBy: string }[] = [];
  for (const group of groups.values()) {
    const [latest, ...older] = [...group].sort((a, b) => byCreatedAt(b, a));
    if (!latest) continue;
    keep.push(latest);
    for (const entry of older) superseded.push({ entry, supersededBy: latest.id });
  }
  return {
    keep: keep.sort(byCreatedAt),
    superseded: superseded.sort((a, b) => byCreatedAt(a.entry, b.entry)),
  };
}

function escapeStatusText(text: string): string {
  return text.replaceAll("[", "\\u005b").replaceAll("<", "\\u003c");
}

/** status の提示 1 行。処理の指示・error 表現を持たず、改行を含まない。 */
export function renderStatusLine(entry: StatusSubject): string {
  const sender = `${entry.producer?.provider ?? "unknown"}:${entry.producer?.sessionId ?? "unknown"}`;
  const body = [...entry.body.replace(/\s+/g, " ").trim()]
    .slice(0, STATUS_LINE_BODY_MAX_CHARS)
    .join("")
    .replace(STATUS_FORBIDDEN_WORDS, "-");
  return `[UT_TDD_STATUS] ${escapeStatusText(`${sender} ${entry.createdAt} ${body}`)}`;
}

/** 期限 (createdAt から 24 時間) を過ぎた status。 */
export function isStatusExpired(entry: { createdAt: string }, nowMs: number): boolean {
  return nowMs - Date.parse(entry.createdAt) >= STATUS_EXPIRY_MS;
}

export type StatusState = "pending_unshown" | "pending_shown" | "superseded" | "expired";
export type StatusRoute = "session_start" | "piggyback" | "user_prompt";

/** 状態ごとの提示経路 (不変条件 g の機械導出)。pending は必ず 1 つ以上の経路を持つ。 */
export function statusPresentationRoutes(
  state: StatusState,
  options: { userPromptWired?: boolean } = {},
): StatusRoute[] {
  if (state === "superseded" || state === "expired") return [];
  return [
    "session_start",
    "piggyback",
    ...(options.userPromptWired ? (["user_prompt"] as const) : []),
  ];
}

const STATUS_MARKER_KEYS = ["schema", "entryId", "reason", "terminalAt", "purpose"];

/**
 * 親 parser (readTerminalMarker) が status_* reason の marker に追加で課す形の検査。
 * status_superseded は supersededBy を持つ 6 key、status_expired は 5 key。
 * status_* 以外の reason が supersededBy を持つ marker も無効。
 */
export function isValidStatusMarkerShape(value: Record<string, unknown>): boolean {
  const reason = value.reason;
  const keys = Object.keys(value);
  const isStatusReason = (STATUS_TERMINAL_REASONS as readonly unknown[]).includes(reason);
  if (!isStatusReason) return !("supersededBy" in value);
  if (value.purpose !== "memory") return false;
  const expected =
    reason === "status_superseded" ? [...STATUS_MARKER_KEYS, "supersededBy"] : STATUS_MARKER_KEYS;
  if (keys.length !== expected.length || !expected.every((key) => keys.includes(key))) return false;
  return (
    reason !== "status_superseded" ||
    (typeof value.supersededBy === "string" &&
      value.supersededBy.length > 0 &&
      value.supersededBy !== value.entryId)
  );
}
