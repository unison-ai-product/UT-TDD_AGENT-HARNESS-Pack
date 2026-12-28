import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { notifyClaudeFromMemory } from "../src/cli/notify-claude.ts";
import type { MemoryEntry } from "../src/memory/index.ts";
import {
  buildClaudeProviderInboxEntry,
  CLAUDE_INBOX_SCHEMA,
  CLAUDE_INBOX_TERMINAL_SCHEMA,
  CLAUDE_WAKE_GENERATION_SCHEMA,
  claudeWorkspaceId,
  computeClaudeProviderEntryId,
  computeClaudeProviderEnvelopeDigest,
  decodeClaudeInboxEntry,
  publishClaudeInboxEntry,
  resolveLiveClaudeTarget,
  resolveLiveClaudeWorkspace,
  summarizeUnclaimedInbox,
  terminalIds,
  validateClaudeProviderEnvelope,
  waitForClaudeMemory,
} from "../src/runtime/claude-memory-wake.ts";
import { registerClaudeWakeGenerationForSessionStart } from "../src/runtime/claude-wake-session-start.ts";
import { resolveProjectMemoryRoot } from "../src/runtime/project-memory-root.ts";
import { seedFixtureTemplate } from "./support/claude-memory-wake-fixture.ts";

const memory: MemoryEntry = {
  memory_id: "memory:project:review-218",
  kind: "project",
  title: "review 218",
  body: "Issue #218をレビューする。",
  tags: ["claude"],
  source_path: ".ut-tdd/memory/project-review-218.md",
  updated_at: "2026-08-03T09:00:00.000Z",
  content_hash: "a".repeat(64),
};
const wakeFixture = seedFixtureTemplate(
  "fixture/claude-memory-wake-liveness",
  "ut-tdd-claude-wake-liveness",
);
const fixture = (): string => wakeFixture.copy();

function wakeRuntimeRoot(root: string): string {
  const project = resolveProjectMemoryRoot(root);
  if (!project.ok) throw new Error(project.reason);
  return join(project.runtimeBusRoot, "claude-memory-wake");
}

describe("Claude HARNESS memory wake liveness", () => {
  it("U-MEMWAKE-001補遺: どの author family の review でも受領済みの印を認める", () => {
    const root = fixture();
    try {
      const requestDigest = "b".repeat(64);
      const families = ["codex", "claude", "gemini"];
      for (const authorFamily of families) {
        writeFileSync(
          join(root, `${authorFamily}.terminal.json`),
          JSON.stringify({
            schema: CLAUDE_INBOX_TERMINAL_SCHEMA,
            entryId: `entry-${authorFamily}`,
            reason: "claimed",
            terminalAt: "2026-12-28T00:00:00.000Z",
            purpose: "review",
            requestDigest,
            requestPath: `.ut-tdd/review/requests/${requestDigest}.json`,
            memoryPath: memory.source_path,
            pr: 218,
            exactHead: "c".repeat(40),
            reviewRevision: "r1",
            authorFamily,
          }),
        );
      }
      expect([...terminalIds(root)].sort()).toEqual(families.map((name) => `entry-${name}`).sort());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-MEMWAKE-LIVENESS-015: lane provider binding rejects another provider", () => {
    const root = fixture();
    try {
      const project = resolveProjectMemoryRoot(root);
      if (!project.ok) throw new Error(project.reason);
      const lane = buildClaudeProviderInboxEntry({
        memory,
        projectId: project.projectId,
        operationId: "pmemroot-007-lane",
        workspaceId: claudeWorkspaceId(root),
        producer: { provider: "codex", sessionId: "codex-session" },
        target: { scope: "lane", provider: "claude" },
      });
      const laneExpected = {
        projectId: project.projectId,
        memoryId: memory.memory_id,
        operationId: "pmemroot-007-lane",
        producer: { provider: "codex" as const, sessionId: "codex-session" },
        target: { scope: "lane" as const, provider: "claude" as const },
      };
      const foreignLane = {
        ...lane,
        target: { scope: "lane" as const, provider: "codex" as const },
      };
      const foreignLaneWithDigest = {
        ...foreignLane,
        envelopeDigest: computeClaudeProviderEnvelopeDigest(foreignLane),
      };
      expect(
        validateClaudeProviderEnvelope(
          {
            ...foreignLaneWithDigest,
            id: computeClaudeProviderEntryId(foreignLaneWithDigest),
          },
          laneExpected,
        ),
      ).toEqual({ ok: false, reason: "target_provider_mismatch" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-MEMWAKE-LIVENESS-010: time alone does not expire a valid registered workspace", () => {
    const root = fixture();
    try {
      const runtime = wakeRuntimeRoot(root);
      expect(
        registerClaudeWakeGenerationForSessionStart({ repoRoot: root, sessionId: "session-aged" }),
      ).toEqual({ ok: true });
      const markerPath = join(runtime, "session-aged.generation");
      const old = new Date(Date.now() - 16 * 60 * 1_000);
      utimesSync(markerPath, old, old);
      const project = resolveProjectMemoryRoot(root);
      if (!project.ok) throw new Error(project.reason);
      publishClaudeInboxEntry(
        root,
        buildClaudeProviderInboxEntry({
          memory,
          projectId: project.projectId,
          operationId: "aged-marker-backlog-warning",
          workspaceId: claudeWorkspaceId(root),
          producer: { provider: "codex", sessionId: "producer" },
          target: { scope: "lane", provider: "claude" },
          now: new Date(Date.now() - 16 * 60 * 1_000).toISOString(),
        }),
      );
      expect(resolveLiveClaudeWorkspace(root)).toEqual({
        ok: true,
        workspaceId: claudeWorkspaceId(root),
      });
      expect(resolveLiveClaudeTarget(root)).toMatchObject({
        ok: true,
        sessionId: "session-aged",
      });
      const backlog = summarizeUnclaimedInbox(root, claudeWorkspaceId(root));
      expect(backlog.sessionStatus).toBe("unknown");
      expect(backlog.activeSessionCount).toBe(0);
      expect(backlog.warningCodes).toContain("age");
      expect(backlog.warningCodes).toContain("session_unknown");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-MEMWAKE-LIVENESS-011: SessionStart supersedes an older Stop waiter", async () => {
    const root = fixture();
    let releaseWait: (() => void) | undefined;
    let announceWait: (() => void) | undefined;
    const waiting = new Promise<void>((resolve) => {
      announceWait = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      releaseWait = resolve;
    });
    try {
      const oldWaiter = waitForClaudeMemory({
        repoRoot: root,
        sessionId: "old-session",
        pollIntervalMs: 10,
        maxWaitMs: 10_000,
        sleep: async () => {
          announceWait?.();
          await blocked;
        },
      });
      await waiting;
      expect(
        registerClaudeWakeGenerationForSessionStart({
          repoRoot: root,
          sessionId: "new-session",
        }),
      ).toEqual({ ok: true });
      releaseWait?.();
      await expect(oldWaiter).resolves.toEqual({ kind: "superseded" });
    } finally {
      releaseWait?.();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-MEMWAKE-LIVENESS-011: a late old Stop cannot supersede the newest SessionStart", async () => {
    const root = fixture();
    try {
      expect(
        registerClaudeWakeGenerationForSessionStart({
          repoRoot: root,
          sessionId: "old-session-start",
        }),
      ).toEqual({ ok: true });
      expect(
        registerClaudeWakeGenerationForSessionStart({
          repoRoot: root,
          sessionId: "new-session-start",
        }),
      ).toEqual({ ok: true });
      await expect(
        waitForClaudeMemory({
          repoRoot: root,
          sessionId: "old-session-start",
          pollIntervalMs: 10,
          maxWaitMs: 100,
        }),
      ).resolves.toEqual({ kind: "superseded" });
      expect(resolveLiveClaudeTarget(root)).toMatchObject({
        ok: true,
        sessionId: "new-session-start",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-MEMWAKE-LIVENESS-012: an unclaimed lane action transfers once to the next session", async () => {
    const root = fixture();
    let releaseWait: (() => void) | undefined;
    let announceWait: (() => void) | undefined;
    const waiting = new Promise<void>((resolve) => {
      announceWait = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      releaseWait = resolve;
    });
    try {
      const project = resolveProjectMemoryRoot(root);
      if (!project.ok) throw new Error(project.reason);
      const oldWaiter = waitForClaudeMemory({
        repoRoot: root,
        sessionId: "action-old-session",
        pollIntervalMs: 10,
        maxWaitMs: 10_000,
        sleep: async () => {
          announceWait?.();
          await blocked;
        },
      });
      await waiting;
      const action = buildClaudeProviderInboxEntry({
        memory,
        projectId: project.projectId,
        operationId: "clear-lane-action",
        workspaceId: claudeWorkspaceId(root),
        producer: { provider: "codex", sessionId: "producer" },
        target: { scope: "lane", provider: "claude" },
      });
      const actionPath = publishClaudeInboxEntry(root, action);
      expect(existsSync(actionPath)).toBe(true);
      expect(
        registerClaudeWakeGenerationForSessionStart({
          repoRoot: root,
          sessionId: "action-new-session",
        }),
      ).toEqual({ ok: true });
      releaseWait?.();
      await expect(oldWaiter).resolves.toEqual({ kind: "superseded" });

      const nextWaiter = await waitForClaudeMemory({
        repoRoot: root,
        sessionId: "action-new-session",
        pollIntervalMs: 10,
        maxWaitMs: 100,
      });
      expect(nextWaiter).toMatchObject({ kind: "delivered", entry: { id: action.id } });
      expect(terminalIds(wakeRuntimeRoot(root)).has(action.id)).toBe(true);
    } finally {
      releaseWait?.();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-MEMWAKE-LIVENESS-017: replacement session can receive while the old Stop remains superseded", async () => {
    const root = fixture();
    let releaseWait: (() => void) | undefined;
    let announceWait: (() => void) | undefined;
    const waiting = new Promise<void>((resolve) => {
      announceWait = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      releaseWait = resolve;
    });
    try {
      const project = resolveProjectMemoryRoot(root);
      if (!project.ok) throw new Error(project.reason);
      const oldWaiter = waitForClaudeMemory({
        repoRoot: root,
        sessionId: "retired-before-clear",
        pollIntervalMs: 10,
        maxWaitMs: 10_000,
        sleep: async () => {
          announceWait?.();
          await blocked;
        },
      });
      await waiting;
      const action = buildClaudeProviderInboxEntry({
        memory,
        projectId: project.projectId,
        operationId: "replacement-session-lane-action",
        workspaceId: claudeWorkspaceId(root),
        producer: { provider: "codex", sessionId: "producer" },
        target: { scope: "lane", provider: "claude" },
      });
      publishClaudeInboxEntry(root, action);
      const replacementWaiter = waitForClaudeMemory({
        repoRoot: root,
        sessionId: "replacement-session",
        pollIntervalMs: 10,
        maxWaitMs: 10_000,
      });
      await expect(replacementWaiter).resolves.toMatchObject({
        kind: "delivered",
        entry: { id: action.id },
      });
      releaseWait?.();
      await expect(oldWaiter).resolves.toEqual({ kind: "superseded" });
    } finally {
      releaseWait?.();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-MEMWAKE-LIVENESS-014: mixed workspace markers deny routing without losing the local lane action", async () => {
    const root = fixture();
    try {
      const runtime = wakeRuntimeRoot(root);
      mkdirSync(runtime, { recursive: true });
      const localWorkspaceId = claudeWorkspaceId(root);
      const foreignMarker = join(runtime, "foreign.generation");
      writeFileSync(
        join(runtime, "local.generation"),
        `${JSON.stringify({
          schema: CLAUDE_WAKE_GENERATION_SCHEMA,
          generation: "local-aged",
          workspaceId: localWorkspaceId,
          inboxSchema: CLAUDE_INBOX_SCHEMA,
        })}\n`,
        "utf8",
      );
      writeFileSync(
        foreignMarker,
        `${JSON.stringify({
          schema: CLAUDE_WAKE_GENERATION_SCHEMA,
          generation: "foreign-old",
          workspaceId: "b".repeat(64),
          inboxSchema: CLAUDE_INBOX_SCHEMA,
        })}\n`,
        "utf8",
      );
      const old = new Date(Date.now() - 16 * 60 * 1_000);
      utimesSync(join(runtime, "local.generation"), old, old);
      expect(resolveLiveClaudeWorkspace(root)).toEqual({
        ok: false,
        reason: "ambiguous_live_claude_workspace",
      });

      const project = resolveProjectMemoryRoot(root);
      if (!project.ok) throw new Error(project.reason);
      const actionPath = notifyClaudeFromMemory({
        repoRoot: root,
        projectId: project.projectId,
        memory,
        operationId: "mixed-workspace-local-lane",
        noticeKind: "action",
      });
      const action = decodeClaudeInboxEntry(readFileSync(actionPath, "utf8"));
      if (!action) throw new Error("published implicit action did not decode");
      expect(action).toMatchObject({
        targetWorkspaceId: localWorkspaceId,
        target: { scope: "lane", provider: "claude" },
      });

      rmSync(foreignMarker);
      expect(
        registerClaudeWakeGenerationForSessionStart({ repoRoot: root, sessionId: "local-next" }),
      ).toEqual({ ok: true });
      const result = await waitForClaudeMemory({
        repoRoot: root,
        sessionId: "local-next",
        pollIntervalMs: 10,
        maxWaitMs: 100,
      });
      expect(result).toMatchObject({ kind: "delivered", entry: { id: action.id } });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
