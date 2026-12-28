import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  resolveLiveClaudeTarget,
  waitForClaudeMemory,
} from "../src/runtime/claude-memory-wake.ts";
import { resolveProjectMemoryRoot } from "../src/runtime/project-memory-root.ts";
import { writeFakeClaude } from "./support/claude-probe-fixture.ts";
import { ensureTrackedProjectIdentity } from "./support/project-identity-fixture.ts";

const repoRoot = process.cwd();
const cliPath = join(repoRoot, "src", "cli.ts");

function runCli(cwd: string, args: string[], input: unknown, env: NodeJS.ProcessEnv) {
  return spawnSync("node", [cliPath, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
    input: JSON.stringify(input),
    windowsHide: true,
  });
}

describe("Claude SessionStart wake generation registration", () => {
  it("CANDIDATE-MEMWAKE-LIVENESS-016: hook session ID owns registration across CLI overrides and delegation", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ut-tdd-session-start-wake-registration-"));
    try {
      ensureTrackedProjectIdentity(cwd, "fixture/session-start-wake-registration");
      const nonClaude = runCli(
        cwd,
        ["session", "start"],
        { hook_event_name: "SessionStart", session_id: "codex-session" },
        { CLAUDE_CODE_ENTRYPOINT: "" },
      );
      expect(nonClaude.status).toBe(0);
      expect(resolveLiveClaudeTarget(cwd)).toMatchObject({
        ok: false,
        reason: "no_live_claude_workspace",
      });

      const disabled = runCli(
        cwd,
        ["session", "start"],
        { hook_event_name: "SessionStart", session_id: "disabled-session" },
        { CLAUDE_CODE_ENTRYPOINT: "claude-vscode", UT_TDD_DISABLE_CLAUDE_MEMORY_WAKE: "1" },
      );
      expect(disabled.status).toBe(0);
      expect(resolveLiveClaudeTarget(cwd)).toMatchObject({
        ok: false,
        reason: "no_live_claude_workspace",
      });

      const missingSessionId = runCli(
        cwd,
        ["session", "start", "--session", "cli-only-session"],
        { hook_event_name: "SessionStart" },
        { CLAUDE_CODE_ENTRYPOINT: "claude-vscode", UT_TDD_DISABLE_CLAUDE_MEMORY_WAKE: "0" },
      );
      expect(missingSessionId.status).toBe(0);
      expect(resolveLiveClaudeTarget(cwd)).toMatchObject({
        ok: false,
        reason: "no_live_claude_workspace",
      });

      const first = runCli(
        cwd,
        ["session", "start", "--session", "cli-override-session"],
        { hook_event_name: "SessionStart", session_id: "claude-before-clear", source: "startup" },
        { CLAUDE_CODE_ENTRYPOINT: "claude-vscode", UT_TDD_DISABLE_CLAUDE_MEMORY_WAKE: "0" },
      );
      expect(first.status).toBe(0);
      expect(resolveLiveClaudeTarget(cwd)).toMatchObject({
        ok: true,
        sessionId: "claude-before-clear",
      });

      const claudeBin = writeFakeClaude(join(cwd, "fake-provider"), {
        version: "Claude Code v2.1.138",
      });
      const delegated = runCli(
        cwd,
        ["claude", "--role", "se", "--task", "delegation must preserve GUI target"],
        {},
        {
          CLAUDE_CODE_ENTRYPOINT: "claude-vscode",
          UT_TDD_DISABLE_CLAUDE_MEMORY_WAKE: "0",
          UT_TDD_CLAUDE_BIN: claudeBin,
        },
      );
      expect(delegated.status, `${delegated.stdout}\n${delegated.stderr}`).toBe(0);
      expect(resolveLiveClaudeTarget(cwd)).toMatchObject({
        ok: true,
        sessionId: "claude-before-clear",
      });

      const afterClear = runCli(
        cwd,
        ["session", "start"],
        { hook_event_name: "SessionStart", session_id: "claude-after-clear", source: "clear" },
        { CLAUDE_CODE_ENTRYPOINT: "claude-vscode", UT_TDD_DISABLE_CLAUDE_MEMORY_WAKE: "0" },
      );
      expect(afterClear.status).toBe(0);
      expect(resolveLiveClaudeTarget(cwd)).toMatchObject({
        ok: true,
        sessionId: "claude-after-clear",
      });
      await expect(
        waitForClaudeMemory({
          repoRoot: cwd,
          sessionId: "claude-before-clear",
          pollIntervalMs: 10,
          maxWaitMs: 20,
        }),
      ).resolves.toEqual({ kind: "superseded" });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each([
    "startup",
    "resume",
  ] as const)("CANDIDATE-MEMWAKE-LIVENESS-017: source %s allows the replaced session's next Stop to reactivate", async (source) => {
    const cwd = mkdtempSync(join(tmpdir(), "ut-tdd-session-start-wake-reactivation-"));
    try {
      ensureTrackedProjectIdentity(cwd, `fixture/session-start-wake-${source}`);
      for (const [sessionId, sessionSource] of [
        ["session-s", "startup"],
        ["session-t", source],
      ] as const) {
        const started = runCli(
          cwd,
          ["session", "start"],
          { hook_event_name: "SessionStart", session_id: sessionId, source: sessionSource },
          { CLAUDE_CODE_ENTRYPOINT: "claude-vscode", UT_TDD_DISABLE_CLAUDE_MEMORY_WAKE: "0" },
        );
        expect(started.status).toBe(0);
      }
      expect(resolveLiveClaudeTarget(cwd)).toMatchObject({ ok: true, sessionId: "session-t" });
      await expect(
        waitForClaudeMemory({
          repoRoot: cwd,
          sessionId: "session-t",
          pollIntervalMs: 10,
          maxWaitMs: 20,
        }),
      ).resolves.toEqual({ kind: "timeout" });
      await expect(
        waitForClaudeMemory({
          repoRoot: cwd,
          sessionId: "session-s",
          pollIntervalMs: 10,
          maxWaitMs: 20,
        }),
      ).resolves.toEqual({ kind: "timeout" });
      expect(resolveLiveClaudeTarget(cwd)).toMatchObject({ ok: true, sessionId: "session-s" });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each([
    "clear",
    "",
    "unknown-source",
    "__ut_tdd_claude_stop__",
  ] as const)("CANDIDATE-MEMWAKE-LIVENESS-018: source %s does not permit a replaced session to reactivate", async (source) => {
    const cwd = mkdtempSync(join(tmpdir(), "ut-tdd-session-start-wake-deny-"));
    try {
      ensureTrackedProjectIdentity(cwd, `fixture/session-start-wake-deny-${source ?? "missing"}`);
      const gui = runCli(
        cwd,
        ["session", "start"],
        { hook_event_name: "SessionStart", session_id: "session-s", source: "startup" },
        { CLAUDE_CODE_ENTRYPOINT: "claude-vscode", UT_TDD_DISABLE_CLAUDE_MEMORY_WAKE: "0" },
      );
      expect(gui.status).toBe(0);
      const input = {
        hook_event_name: "SessionStart",
        session_id: "session-t",
        ...(source === undefined ? {} : { source }),
      };
      const replaced = runCli(cwd, ["session", "start"], input, {
        CLAUDE_CODE_ENTRYPOINT: "claude-vscode",
        UT_TDD_DISABLE_CLAUDE_MEMORY_WAKE: "0",
      });
      expect(replaced.status).toBe(0);
      await expect(
        waitForClaudeMemory({
          repoRoot: cwd,
          sessionId: "session-s",
          pollIntervalMs: 10,
          maxWaitMs: 20,
        }),
      ).resolves.toEqual({ kind: "superseded" });
      expect(resolveLiveClaudeTarget(cwd)).toMatchObject({ ok: true, sessionId: "session-t" });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  it("CANDIDATE-MEMWAKE-LIVENESS-018: legacy handoff with neither field permits the prior Stop", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ut-tdd-session-start-wake-legacy-"));
    try {
      ensureTrackedProjectIdentity(cwd, "fixture/session-start-wake-legacy");
      for (const [sessionId, source] of [
        ["session-s", "startup"],
        ["session-t", "clear"],
      ] as const) {
        const started = runCli(
          cwd,
          ["session", "start"],
          { hook_event_name: "SessionStart", session_id: sessionId, source },
          { CLAUDE_CODE_ENTRYPOINT: "claude-vscode", UT_TDD_DISABLE_CLAUDE_MEMORY_WAKE: "0" },
        );
        expect(started.status).toBe(0);
      }
      const project = resolveProjectMemoryRoot(cwd);
      if (!project.ok) throw new Error(project.reason);
      const handoffs = join(project.runtimeBusRoot, "claude-memory-wake", "handoffs");
      const files = readdirSync(handoffs).filter((name) =>
        /^\d+-session-s\.restart\.json$/.test(name),
      );
      expect(files).toHaveLength(1);
      const handoffPath = join(handoffs, files[0]);
      const handoff = JSON.parse(readFileSync(handoffPath, "utf8")) as Record<string, unknown>;
      expect(handoff).toMatchObject({
        previousSessionId: "session-s",
        replacementSessionId: "session-t",
      });
      delete handoff.initiator;
      delete handoff.source;
      writeFileSync(handoffPath, `${JSON.stringify(handoff)}\n`, "utf8");
      await expect(
        waitForClaudeMemory({
          repoRoot: cwd,
          sessionId: "session-s",
          pollIntervalMs: 10,
          maxWaitMs: 20,
        }),
      ).resolves.toEqual({ kind: "timeout" });
      expect(resolveLiveClaudeTarget(cwd)).toMatchObject({ ok: true, sessionId: "session-s" });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
