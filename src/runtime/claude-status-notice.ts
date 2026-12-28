/**
 * noticeKind=status の発行後処理・期限・提示 (Pack#46、issue #1062)。
 * 契約: dev/docs/design/harness/L6-function-design/notification-kind.md §4。
 * oracle: CANDIDATE-U-NOTIFKIND-008 / 009 / 011〜015。status は claim しない (Stop を止めない)。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileIfAbsentSync } from "../shared/fs.ts";
import {
  type ClaudeInboxEntry,
  claimedIds,
  inboxFileStem,
  publishClaudeInboxEntry,
  readInboxAtRuntimeRoot,
  terminalIds,
  terminalMarkerPath,
  writeAuditLog,
} from "./claude-memory-wake.ts";
import {
  byCreatedAt,
  collapseStatusEntries,
  isStatusExpired,
  renderStatusLine,
  resolveNoticeKind,
  STATUS_PIGGYBACK_MAX,
  type StatusRoute,
  type StatusSubject,
} from "./claude-notice-kind.ts";
import {
  CLAUDE_PROVIDER_INBOX_SCHEMA,
  type ClaudeProviderMemoryInboxEntry,
  computeClaudeProviderEntryId,
  computeClaudeProviderEnvelopeDigest,
} from "./claude-provider-envelope.ts";
import { CLAUDE_INBOX_TERMINAL_SCHEMA, failClosedStatusMarkerIds } from "./claude-status-marker.ts";
import { requireProjectMemoryRoot } from "./project-memory-root.ts";

type ProjectMemoryRoot = ReturnType<typeof requireProjectMemoryRoot>;

type StatusEntry = ClaudeProviderMemoryInboxEntry & StatusSubject;

interface StatusContext {
  readonly repoRoot: string;
  readonly root: string;
  readonly workspaceId: string;
  readonly projectId: string;
}

function contextFor(
  repoRoot: string,
  project: ProjectMemoryRoot = requireProjectMemoryRoot(repoRoot),
): StatusContext {
  return {
    repoRoot,
    root: join(project.runtimeBusRoot, "claude-memory-wake"),
    workspaceId: project.projectNamespace,
    projectId: project.projectId,
  };
}

function isStatusEntry(entry: ClaudeInboxEntry, ctx: StatusContext): entry is StatusEntry {
  if (entry.schemaVersion !== CLAUDE_PROVIDER_INBOX_SCHEMA) return false;
  return (
    resolveNoticeKind(entry) === "status" &&
    entry.purpose === "memory" &&
    entry.projectId === ctx.projectId &&
    entry.targetWorkspaceId === ctx.workspaceId &&
    entry.envelopeDigest === computeClaudeProviderEnvelopeDigest(entry) &&
    entry.id === computeClaudeProviderEntryId(entry)
  );
}

/** 未 terminal・未 claim の status (marker が壊れた entry は fail-close で除く)。 */
function pendingStatus(ctx: StatusContext): StatusEntry[] {
  const inbox = readInboxAtRuntimeRoot(ctx.root);
  const unavailable = claimedIds(ctx.root);
  for (const id of terminalIds(ctx.root)) unavailable.add(id);
  for (const id of failClosedStatusMarkerIds({
    entries: inbox,
    markerPathFor: (entryId) => terminalMarkerPath(ctx.root, entryId),
    audit: (event) => writeAuditLog(ctx.repoRoot, event),
  })) {
    unavailable.add(id);
  }
  return inbox.filter(
    (entry): entry is StatusEntry => isStatusEntry(entry, ctx) && !unavailable.has(entry.id),
  );
}

function writeStatusMarker(
  ctx: StatusContext,
  input: {
    entryId: string;
    reason: "status_superseded" | "status_expired";
    at: string;
    supersededBy?: string;
  },
): boolean {
  const marker = {
    schema: CLAUDE_INBOX_TERMINAL_SCHEMA,
    entryId: input.entryId,
    reason: input.reason,
    terminalAt: input.at,
    purpose: "memory",
    ...(input.supersededBy ? { supersededBy: input.supersededBy } : {}),
  };
  return writeFileIfAbsentSync(
    terminalMarkerPath(ctx.root, input.entryId),
    `${JSON.stringify(marker)}\n`,
    {
      mode: 0o600,
    },
  );
}

function shownPath(ctx: StatusContext, entryId: string): string {
  return join(ctx.root, `${inboxFileStem(entryId)}.shown`);
}

/** 24 時間を過ぎた status を status_expired にする。提示の有無を監査 log で区別する (§4.4)。 */
function expireStatus(ctx: StatusContext, nowIso: string): void {
  for (const entry of pendingStatus(ctx)) {
    if (!isStatusExpired(entry, Date.parse(nowIso))) continue;
    if (!writeStatusMarker(ctx, { entryId: entry.id, reason: "status_expired", at: nowIso }))
      continue;
    const shown = existsSync(shownPath(ctx, entry.id));
    writeAuditLog(ctx.repoRoot, {
      event: shown ? "status_expired" : "status_expired_unshown",
      entryId: entry.id,
    });
  }
}

/** 同じ送り手・同じ宛先の status を最新 1 件へ畳み、古いものに status_superseded を書く (削除しない)。 */
function supersedeStatus(ctx: StatusContext, nowIso: string): void {
  for (const { entry, supersededBy } of collapseStatusEntries(pendingStatus(ctx)).superseded) {
    writeStatusMarker(ctx, {
      entryId: entry.id,
      reason: "status_superseded",
      at: nowIso,
      supersededBy,
    });
  }
}

/** 発行口。status なら発行直後に畳み込む (読み取り側の最新 1 件選択と二重化)。 */
export function publishClaudeNotice(
  repoRoot: string,
  entry: ClaudeInboxEntry,
  nowIso: string = new Date().toISOString(),
): string {
  const path = publishClaudeInboxEntry(repoRoot, entry);
  if (resolveNoticeKind(entry) === "status") supersedeStatus(contextFor(repoRoot), nowIso);
  return path;
}

function laneVisible(entry: StatusEntry, env: NodeJS.ProcessEnv): boolean {
  const role = (entry.target as { role?: string }).role;
  return role === undefined || env.UT_TDD_LANE === `claude/${role}`;
}

function seenPath(ctx: StatusContext, sessionId: string): string {
  return join(ctx.root, "status-seen", `${inboxFileStem(sessionId)}.json`);
}

function readSeen(path: string): Set<string> {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return new Set(
      Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [],
    );
  } catch {
    return new Set();
  }
}

/** pending な status のうち、この session がまだ見ていないものを提示行にする。terminal 化はしない。 */
export function presentStatusNotices(input: {
  repoRoot: string;
  sessionId: string;
  route: StatusRoute;
  now?: string;
  env?: NodeJS.ProcessEnv;
  project?: ProjectMemoryRoot;
}): string[] {
  const ctx = contextFor(input.repoRoot, input.project);
  const nowIso = input.now ?? new Date().toISOString();
  expireStatus(ctx, nowIso);
  supersedeStatus(ctx, nowIso);
  const path = seenPath(ctx, input.sessionId);
  const seen = readSeen(path);
  const fresh = pendingStatus(ctx)
    .filter((entry) => laneVisible(entry, input.env ?? process.env) && !seen.has(entry.id))
    .sort((a, b) => byCreatedAt(b, a))
    .slice(0, input.route === "piggyback" ? STATUS_PIGGYBACK_MAX : undefined)
    .reverse();
  if (fresh.length === 0) return [];
  mkdirSync(join(ctx.root, "status-seen"), { recursive: true });
  writeFileSync(path, JSON.stringify([...seen, ...fresh.map((entry) => entry.id)]), {
    mode: 0o600,
  });
  for (const entry of fresh) {
    writeFileIfAbsentSync(shownPath(ctx, entry.id), `${nowIso}\n`, { mode: 0o600 });
    writeAuditLog(input.repoRoot, {
      event: "status_shown",
      entryId: entry.id,
      route: input.route,
      sessionId: input.sessionId,
    });
  }
  return fresh.map((entry) => renderStatusLine(entry));
}

/** action の配送 block の末尾へ status を相乗りさせる。追加の block・待機・exit 2 は作らない。 */
export function appendStatusPiggyback(
  message: string,
  input: { repoRoot: string; sessionId?: string },
): string {
  try {
    const lines = presentStatusNotices({
      repoRoot: input.repoRoot,
      sessionId: input.sessionId ?? "ut-tdd-cli",
      route: "piggyback",
    });
    return lines.length > 0 ? `${message}\n${lines.join("\n")}` : message;
  } catch {
    return message;
  }
}

/** SessionStart で stdout に出す 1 行ずつの文脈。失敗しても session を止めない。 */
export function statusSessionStartBlock(input: {
  repoRoot: string;
  sessionId?: string;
  project?: ProjectMemoryRoot;
}): string {
  try {
    const lines = presentStatusNotices({
      ...input,
      sessionId: input.sessionId ?? "ut-tdd-cli",
      route: "session_start",
    });
    return lines.length > 0 ? `${lines.join("\n")}\n` : "";
  } catch {
    return "";
  }
}
