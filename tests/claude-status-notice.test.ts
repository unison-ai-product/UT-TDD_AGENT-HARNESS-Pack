/**
 * noticeKind=status の畳み込み・期限・提示の oracle (Pack#46、issue #1062)。
 * oracle: dev/docs/test-design/harness/L7-unit/L7-notification-kind-test-design.md
 *   CANDIDATE-U-NOTIFKIND-008 / 009 / 011〜015。
 */
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { notifyClaudeFromMemory } from "../src/cli/notify-claude.ts";
import {
  decodeClaudeInboxEntry,
  inboxFileStem,
  publishClaudeInboxEntry,
  terminalIds,
  waitForClaudeMemory,
} from "../src/runtime/claude-memory-wake.ts";
import {
  collapseStatusEntries,
  STATUS_EXPIRY_MS,
  statusPresentationRoutes,
} from "../src/runtime/claude-notice-kind.ts";
import {
  appendStatusPiggyback,
  presentStatusNotices,
  publishClaudeNotice,
} from "../src/runtime/claude-status-notice.ts";
import { seedFixtureTemplate } from "./support/claude-memory-wake-fixture.ts";
import {
  auditLines,
  memoryFor,
  noticeEntry,
  projectIdOf,
  wakeRoot,
} from "./support/notice-kind-fixture.ts";

const wakeFixture = seedFixtureTemplate("fixture/status-notice", "ut-tdd-status-notice");
const T0 = Date.parse("2026-12-11T00:00:00.000Z");
const at = (offsetSeconds: number): string => new Date(T0 + offsetSeconds * 1_000).toISOString();
const NOW = at(60);

function markerOf(root: string, entryId: string): Record<string, unknown> | undefined {
  const path = join(wakeRoot(root), `${inboxFileStem(entryId)}.terminal.json`);
  return existsSync(path)
    ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>)
    : undefined;
}

function publishStatus(root: string, operation: string, createdAt: string, sender = "codex-a") {
  const entry = noticeEntry(root, { operation, createdAt, kind: "status", sender });
  publishClaudeNotice(root, entry, createdAt);
  return entry;
}

function present(
  root: string,
  sessionId: string,
  route: "session_start" | "piggyback" = "session_start",
  now = NOW,
) {
  return presentStatusNotices({ repoRoot: root, sessionId, route, now, env: {} });
}

describe("noticeKind=status: 畳み込みと terminal marker", () => {
  it("CANDIDATE-U-NOTIFKIND-008: 送り手ごとに最新 1 件へ畳み、marker は親 parser で再読込できる", () => {
    const root = wakeFixture.copy();
    // 5 件が pending に揃った状態で畳み込む (発行ごとの畳み込みは supersededBy が連鎖する)。
    const mine = [1, 2, 3, 4, 5].map((n) =>
      noticeEntry(root, { operation: `m${n}`, createdAt: at(n), kind: "status" }),
    );
    for (const entry of mine.slice(0, 4)) publishClaudeInboxEntry(root, entry);
    publishClaudeNotice(root, mine[4] as (typeof mine)[number], at(5));
    const other = publishStatus(root, "o1", at(2), "codex-b");
    const action = noticeEntry(root, { operation: "act", createdAt: at(3) });
    publishClaudeInboxEntry(root, action);
    const latest = mine[4];
    if (!latest) throw new Error("fixture");
    for (const old of mine.slice(0, 4)) {
      expect(markerOf(root, old.id)).toMatchObject({
        reason: "status_superseded",
        supersededBy: latest.id,
        purpose: "memory",
      });
      expect(Object.keys(markerOf(root, old.id) ?? {})).toHaveLength(6);
      expect(existsSync(join(wakeRoot(root), "inbox", `${inboxFileStem(old.id)}.json`))).toBe(true);
    }
    expect(markerOf(root, latest.id)).toBeUndefined();
    expect(markerOf(root, other.id)).toBeUndefined();
    // 親の厳格 parser (terminalIds) が status_superseded を有効と読み、pending に戻さない。
    const terminal = terminalIds(wakeRoot(root));
    expect(terminal.size).toBe(4);
    expect(terminal.has(latest.id)).toBe(false);
    const decoded = [...mine, other];
    for (const entry of decoded) {
      expect(decodeClaudeInboxEntry(JSON.stringify(entry))).toEqual(entry);
    }
    const forward = collapseStatusEntries(decoded);
    const backward = collapseStatusEntries([...decoded].reverse());
    expect(forward.keep.map((entry) => entry.id).sort()).toEqual([latest.id, other.id].sort());
    expect(backward.keep.map((entry) => entry.id).sort()).toEqual(
      forward.keep.map((entry) => entry.id).sort(),
    );
  });

  it("CANDIDATE-U-NOTIFKIND-008: タイムゾーン表記が違っても epoch で最新 1 件を残す", () => {
    const root = wakeFixture.copy();
    // older は 01:00Z (+09:00 表記)、newer は 02:00Z。文字列比較では older が残ってしまう。
    const older = noticeEntry(root, {
      operation: "tz-old",
      createdAt: "2026-12-11T10:00:00.000+09:00",
      kind: "status",
    });
    const newer = noticeEntry(root, {
      operation: "tz-new",
      createdAt: "2026-12-11T02:00:00.000Z",
      kind: "status",
    });
    for (const order of [
      [older, newer],
      [newer, older],
    ]) {
      const { keep, superseded } = collapseStatusEntries(order);
      expect(keep.map((entry) => entry.id)).toEqual([newer.id]);
      expect(superseded.map((item) => item.entry.id)).toEqual([older.id]);
    }
  });

  it("CANDIDATE-U-NOTIFKIND-008: 同時刻は id の大きい方を残す", () => {
    const root = wakeFixture.copy();
    const a = noticeEntry(root, { operation: "tie-a", createdAt: at(1), kind: "status" });
    const b = noticeEntry(root, { operation: "tie-b", createdAt: at(1), kind: "status" });
    const expected = a.id > b.id ? a.id : b.id;
    expect(collapseStatusEntries([a, b]).keep.map((entry) => entry.id)).toEqual([expected]);
    expect(collapseStatusEntries([b, a]).keep.map((entry) => entry.id)).toEqual([expected]);
  });

  it("CANDIDATE-U-NOTIFKIND-008: 無効な status marker は fail-close で notice_marker_invalid を 1 行残す", async () => {
    const cases: Record<string, (id: string) => Record<string, unknown>> = {
      "supersededBy 欠落": (id) => base(id, "status_superseded"),
      "expired に supersededBy": (id) => ({ ...base(id, "status_expired"), supersededBy: "x" }),
      "未知の reason": (id) => base(id, "status_unknown"),
    };
    for (const [label, build] of Object.entries(cases)) {
      const root = wakeFixture.copy();
      const entry = publishStatus(root, "inv", at(1));
      writeFileSync(
        join(wakeRoot(root), `${inboxFileStem(entry.id)}.terminal.json`),
        `${JSON.stringify(build(entry.id))}\n`,
      );
      expect(present(root, "s1"), label).toEqual([]);
      const invalid = auditLines(root).filter((line) => line.event === "notice_marker_invalid");
      expect(invalid.length, label).toBe(1);
    }
    // status でない entry に status_expired が付いていても、配送は fail-close (action は配送対象から外れる)。
    const root = wakeFixture.copy();
    const action = noticeEntry(root, { operation: "act-marker", createdAt: at(1) });
    publishClaudeInboxEntry(root, action);
    writeFileSync(
      join(wakeRoot(root), `${inboxFileStem(action.id)}.terminal.json`),
      `${JSON.stringify(base(action.id, "status_expired"))}\n`,
    );
    const result = await waitForClaudeMemory({
      repoRoot: root,
      sessionId: "claude-s",
      pollIntervalMs: 10,
      maxWaitMs: 50,
    });
    expect(result.kind).toBe("timeout");
    expect(auditLines(root).some((line) => line.event === "notice_marker_invalid")).toBe(true);
  });
});

function base(entryId: string, reason: string): Record<string, unknown> {
  return {
    schema: "ut-tdd.claude-inbox-terminal/v1",
    entryId,
    reason,
    terminalAt: at(2),
    purpose: "memory",
  };
}

describe("noticeKind=status: CLI 発行口 (session の生存に依存しない)", () => {
  it("CANDIDATE-MEMWAKE-LIVENESS-013: statusとimplicit actionを同一workspace laneへ蓄積する", async () => {
    const root = wakeFixture.copy();
    const common = {
      repoRoot: root,
      projectId: projectIdOf(root),
      memory: memoryFor("cli1"),
      operationId: "cli1",
    };
    const path = notifyClaudeFromMemory({ ...common, noticeKind: "status" });
    expect(existsSync(path)).toBe(true);
    const shown = present(root, "next-session");
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain("[UT_TDD_STATUS]");
    expect(() =>
      notifyClaudeFromMemory({ ...common, projectId: "foreign/project", noticeKind: "action" }),
    ).toThrow("claude_provider_project_id_mismatch");
    const actionPath = notifyClaudeFromMemory({
      ...common,
      operationId: "cli-action",
      noticeKind: "action",
    });
    const action = decodeClaudeInboxEntry(readFileSync(actionPath, "utf8"));
    if (!action) throw new Error("published implicit action did not decode");
    expect(action).toMatchObject({
      purpose: "memory",
      targetWorkspaceId: expect.any(String),
      target: { scope: "lane", provider: "claude" },
    });
    expect(present(root, "next-session")).toEqual([]);
    const delivered = await waitForClaudeMemory({
      repoRoot: root,
      sessionId: "next-session",
      pollIntervalMs: 10,
      maxWaitMs: 100,
    });
    expect(delivered.kind).toBe("delivered");
    expect(terminalIds(wakeRoot(root)).has(action.id)).toBe(true);
  });
});

describe("noticeKind=status: 提示 (SessionStart / 相乗り)", () => {
  it("CANDIDATE-U-NOTIFKIND-009: 1 行を 1 度だけ出し、別 session には出し、期限切れは出さない", () => {
    const root = wakeFixture.copy();
    const entry = publishStatus(root, "p1", at(1));
    const first = present(root, "session-a");
    expect(first).toHaveLength(1);
    expect(first[0]?.startsWith("[UT_TDD_STATUS] ")).toBe(true);
    expect(present(root, "session-a")).toEqual([]);
    expect(present(root, "session-b")).toHaveLength(1);
    expect(markerOf(root, entry.id)).toBeUndefined();
    const expired = publishStatus(root, "p2", at(2), "codex-b");
    const later = new Date(T0 + 2_000 + STATUS_EXPIRY_MS + 1_000).toISOString();
    expect(present(root, "session-c", "session_start", later)).toEqual([]);
    expect(markerOf(root, expired.id)).toMatchObject({ reason: "status_expired" });
  });

  it("CANDIDATE-U-NOTIFKIND-011: status は session に固定されず、role 付きは同じ lane にだけ出る", async () => {
    const root = wakeFixture.copy();
    const open = noticeEntry(root, { operation: "lane-open", createdAt: at(1), kind: "status" });
    const roleEntry = noticeEntry(root, {
      operation: "lane-role",
      createdAt: at(2),
      kind: "status",
      role: "control",
      sender: "codex-b",
    });
    expect("sessionId" in open.target).toBe(false);
    publishClaudeNotice(root, open, at(1));
    publishClaudeNotice(root, roleEntry, at(2));
    const stop = await waitForClaudeMemory({
      repoRoot: root,
      sessionId: "session-s",
      pollIntervalMs: 10,
      maxWaitMs: 50,
    });
    expect(stop.kind).toBe("timeout");
    const unbound = presentStatusNotices({
      repoRoot: root,
      sessionId: "session-t",
      route: "session_start",
      now: NOW,
      env: {},
    });
    expect(unbound).toHaveLength(1);
    const bound = presentStatusNotices({
      repoRoot: root,
      sessionId: "session-u",
      route: "session_start",
      now: NOW,
      env: { UT_TDD_LANE: "claude/control" },
    });
    expect(bound).toHaveLength(2);
  });

  it("CANDIDATE-U-NOTIFKIND-012: 同じ session id の再実行では出ず、新しい session id では 1 度出る", () => {
    const root = wakeFixture.copy();
    publishStatus(root, "r12", at(1));
    expect(present(root, "same")).toHaveLength(1);
    expect(present(root, "same")).toEqual([]);
    expect(present(root, "fresh")).toHaveLength(1);
    const shown = auditLines(root).filter((line) => line.event === "status_shown");
    expect(shown).toHaveLength(2);
    expect(shown.map((line) => line.sessionId)).toEqual(["same", "fresh"]);
  });

  it("CANDIDATE-U-NOTIFKIND-013: action の配送 block の末尾に status が最大 5 件相乗りする", () => {
    const root = wakeFixture.copy();
    for (const [index, sender] of ["a", "b", "c", "d", "e", "f"].entries()) {
      publishStatus(root, `pg${index}`, at(index + 1), `codex-${sender}`);
    }
    const message = "[UT_TDD_CLAUDE_INBOX]\n再確認して処理してください。\n[/UT_TDD_CLAUDE_INBOX]";
    // appendStatusPiggyback は wall clock で 24 時間期限を判定するため、時刻を NOW に固定する。
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(NOW));
    try {
      const out = appendStatusPiggyback(message, { repoRoot: root, sessionId: "pg-session" });
      const lines = out.split("\n").filter((line) => line.startsWith("[UT_TDD_STATUS]"));
      expect(out.startsWith(message)).toBe(true);
      expect(lines).toHaveLength(5);
      expect(lines.some((line) => line.includes("codex-a"))).toBe(false);
      expect(lines.join("\n")).not.toContain("再確認して処理");
      // 同じ session の次の配送には出ず、terminal 化もしない。
      expect(appendStatusPiggyback(message, { repoRoot: root, sessionId: "pg-session" })).toContain(
        "codex-a",
      );
      expect(readdirSync(wakeRoot(root)).filter((name) => name.endsWith(".shown")).length).toBe(6);
      expect(terminalIds(wakeRoot(root)).size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("CANDIDATE-U-NOTIFKIND-014: 未提示の期限切れは status_expired_unshown、提示済みは status_expired", () => {
    const root = wakeFixture.copy();
    const unshown = publishStatus(root, "x1", at(1), "codex-a");
    const shown = publishStatus(root, "x2", at(2), "codex-b");
    expect(present(root, "viewer", "session_start", at(3))).toHaveLength(2);
    // 提示済み印を unshown 側から外して「1 度も提示されていない」状態を作る。
    const unshownMarker = join(wakeRoot(root), `${inboxFileStem(unshown.id)}.shown`);
    rmSync(unshownMarker);
    const later = new Date(T0 + 10_000 + STATUS_EXPIRY_MS).toISOString();
    expect(present(root, "viewer2", "session_start", later)).toEqual([]);
    expect(present(root, "viewer3", "session_start", later)).toEqual([]);
    const events = auditLines(root).map((line) => `${line.event}:${line.entryId}`);
    expect(events.filter((event) => event === `status_expired_unshown:${unshown.id}`)).toHaveLength(
      1,
    );
    expect(events.filter((event) => event === `status_expired:${shown.id}`)).toHaveLength(1);
  });

  it("CANDIDATE-U-NOTIFKIND-015: pending な status は必ず提示経路を持つ", () => {
    for (const state of ["pending_unshown", "pending_shown"] as const) {
      const routes = statusPresentationRoutes(state);
      expect(routes.length).toBeGreaterThan(0);
      expect(routes.some((route) => route === "session_start" || route === "piggyback")).toBe(true);
    }
    expect(statusPresentationRoutes("superseded")).toEqual([]);
    expect(statusPresentationRoutes("expired")).toEqual([]);
    expect(statusPresentationRoutes("pending_unshown", { userPromptWired: true })).toContain(
      "user_prompt",
    );
  });
});
