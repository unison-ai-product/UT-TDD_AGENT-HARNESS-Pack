/**
 * status の terminal marker の fail-close 検査 (notification-kind.md §4.1、CANDIDATE-U-NOTIFKIND-008)。
 * 親 parser (claude-memory-wake.ts readTerminalMarker) が受理しない / 整合しない marker を持つ
 * status entry、および status でない entry に付いた status_* marker を配送対象から外す。
 */
import { existsSync, readFileSync } from "node:fs";
import {
  isValidStatusMarkerShape,
  type NoticeKindSubject,
  resolveNoticeKind,
  STATUS_TERMINAL_REASONS,
} from "./claude-notice-kind.ts";

export const CLAUDE_INBOX_TERMINAL_SCHEMA = "ut-tdd.claude-inbox-terminal/v1" as const;

const reported = new Set<string>();

/** 同じ事象の監査行を 1 process で 1 回に絞る (poll のたびに増やさない)。 */
export function reportOnce(key: string, emit: () => void): void {
  if (reported.has(key)) return;
  reported.add(key);
  emit();
}

function readRaw(path: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** status entry の marker は claimed / status_* だけ。status_* は status entry だけに付く。 */
function isReasonAllowedFor(reason: unknown, entry: NoticeKindSubject): boolean {
  const statusReason = (STATUS_TERMINAL_REASONS as readonly unknown[]).includes(reason);
  return resolveNoticeKind(entry) === "status"
    ? statusReason || reason === "claimed"
    : !statusReason;
}

function isConsistentStatusMarker(
  raw: Record<string, unknown>,
  entry: NoticeKindSubject & { id: string },
): boolean {
  return (
    raw.schema === CLAUDE_INBOX_TERMINAL_SCHEMA &&
    raw.entryId === entry.id &&
    typeof raw.terminalAt === "string" &&
    Number.isFinite(Date.parse(raw.terminalAt)) &&
    isValidStatusMarkerShape(raw) &&
    isReasonAllowedFor(raw.reason, entry)
  );
}

export function failClosedStatusMarkerIds(input: {
  entries: readonly (NoticeKindSubject & { id: string })[];
  markerPathFor: (entryId: string) => string;
  audit: (event: Record<string, unknown>) => void;
}): Set<string> {
  const closed = new Set<string>();
  for (const entry of input.entries) {
    const path = input.markerPathFor(entry.id);
    if (!existsSync(path)) continue;
    const raw = readRaw(path);
    const isStatus = resolveNoticeKind(entry) === "status";
    const statusReason = typeof raw?.reason === "string" && raw.reason.startsWith("status_");
    if (!isStatus && !statusReason) continue;
    if (raw && isConsistentStatusMarker(raw, entry)) continue;
    closed.add(entry.id);
    reportOnce(`marker:${path}`, () =>
      input.audit({ event: "notice_marker_invalid", entryId: entry.id }),
    );
  }
  return closed;
}
