import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  resolveLiveClaudeTarget,
  waitForClaudeMemory,
} from "../src/runtime/claude-memory-wake.ts";
import { registerClaudeWakeGenerationForSessionStart } from "../src/runtime/claude-wake-session-start.ts";
import { resolveProjectMemoryRoot } from "../src/runtime/project-memory-root.ts";
import { seedFixtureTemplate } from "./support/claude-memory-wake-fixture.ts";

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

describe("Claude HARNESS memory wake restart liveness", () => {
  it.each([
    "A",
    "B",
    "C",
    "compact",
  ] as const)("CANDIDATE-MEMWAKE-LIVENESS-017: restart order %s uses only the latest non-self handoff", async (scenario) => {
    const root = fixture();
    const register = (sessionId: string, source: string) =>
      expect(
        registerClaudeWakeGenerationForSessionStart({ repoRoot: root, sessionId, source }),
      ).toEqual({
        ok: true,
      });
    const stop = (sessionId: string) =>
      waitForClaudeMemory({ repoRoot: root, sessionId, pollIntervalMs: 10, maxWaitMs: 20 });
    try {
      if (scenario === "A") {
        register("session-s", "startup");
        await expect(stop("session-s")).resolves.toEqual({ kind: "timeout" });
        register("session-t", "startup");
        await expect(stop("session-t")).resolves.toEqual({ kind: "timeout" });
        await expect(stop("session-s")).resolves.toEqual({ kind: "timeout" });
      } else if (scenario === "B") {
        register("session-s", "startup");
        register("session-t", "startup");
        await expect(stop("session-t")).resolves.toEqual({ kind: "timeout" });
        await expect(stop("session-s")).resolves.toEqual({ kind: "timeout" });
        await expect(stop("session-t")).resolves.toEqual({ kind: "timeout" });
      } else if (scenario === "C") {
        register("session-s", "startup");
        register("session-t", "clear");
        register("session-s", "resume");
        register("session-u", "startup");
        await expect(stop("session-u")).resolves.toEqual({ kind: "timeout" });
        await expect(stop("session-s")).resolves.toEqual({ kind: "timeout" });
      } else {
        register("session-s", "startup");
        register("session-t", "compact");
        await expect(stop("session-s")).resolves.toEqual({ kind: "timeout" });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-MEMWAKE-LIVENESS-017: the old session can stop before the replacement Stop starts", async () => {
    const root = fixture();
    try {
      expect(
        registerClaudeWakeGenerationForSessionStart({
          repoRoot: root,
          sessionId: "session-s",
          source: "startup",
        }),
      ).toEqual({ ok: true });
      expect(
        registerClaudeWakeGenerationForSessionStart({
          repoRoot: root,
          sessionId: "session-t",
          source: "startup",
        }),
      ).toEqual({ ok: true });
      await expect(
        waitForClaudeMemory({
          repoRoot: root,
          sessionId: "session-s",
          pollIntervalMs: 10,
          maxWaitMs: 20,
        }),
      ).resolves.toEqual({ kind: "timeout" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    "closed-before-stop",
    "stop-interrupted-by-close",
  ] as const)("CANDIDATE-MEMWAKE-LIVENESS-017: session %s still permits old-session reactivation", async (closeOrder) => {
    const root = fixture();
    let releaseWait: (() => void) | undefined;
    try {
      expect(
        registerClaudeWakeGenerationForSessionStart({
          repoRoot: root,
          sessionId: "session-s",
          source: "startup",
        }),
      ).toEqual({ ok: true });
      expect(
        registerClaudeWakeGenerationForSessionStart({
          repoRoot: root,
          sessionId: "session-t",
          source: "startup",
        }),
      ).toEqual({ ok: true });
      if (closeOrder === "stop-interrupted-by-close") {
        let announceWait: (() => void) | undefined;
        const waiting = new Promise<void>((resolve) => {
          announceWait = resolve;
        });
        const blocked = new Promise<void>((resolve) => {
          releaseWait = resolve;
        });
        const interruptedStop = waitForClaudeMemory({
          repoRoot: root,
          sessionId: "session-t",
          pollIntervalMs: 10,
          maxWaitMs: 1_000,
          sleep: async () => {
            announceWait?.();
            await blocked;
          },
        });
        await waiting;
        await expect(
          waitForClaudeMemory({
            repoRoot: root,
            sessionId: "session-s",
            pollIntervalMs: 10,
            maxWaitMs: 20,
          }),
        ).resolves.toEqual({ kind: "timeout" });
        releaseWait?.();
        await expect(interruptedStop).resolves.toEqual({ kind: "superseded" });
      } else {
        await expect(
          waitForClaudeMemory({
            repoRoot: root,
            sessionId: "session-s",
            pollIntervalMs: 10,
            maxWaitMs: 20,
          }),
        ).resolves.toEqual({ kind: "timeout" });
      }
    } finally {
      releaseWait?.();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-MEMWAKE-LIVENESS-019: current generation outranks an old same-name superseded marker", async () => {
    const root = fixture();
    try {
      expect(
        registerClaudeWakeGenerationForSessionStart({ repoRoot: root, sessionId: "foo" }),
      ).toEqual({ ok: true });
      expect(
        registerClaudeWakeGenerationForSessionStart({ repoRoot: root, sessionId: "other" }),
      ).toEqual({ ok: true });
      expect(
        registerClaudeWakeGenerationForSessionStart({ repoRoot: root, sessionId: "foo" }),
      ).toEqual({ ok: true });
      const supersededRoot = join(wakeRuntimeRoot(root), "superseded");
      mkdirSync(supersededRoot, { recursive: true });
      writeFileSync(join(supersededRoot, "99-xx-foo.generation"), "not foo's marker\n", "utf8");
      expect(resolveLiveClaudeTarget(root)).toMatchObject({ ok: true, sessionId: "foo" });
      await expect(
        waitForClaudeMemory({
          repoRoot: root,
          sessionId: "foo",
          pollIntervalMs: 10,
          maxWaitMs: 10,
        }),
      ).resolves.toEqual({ kind: "timeout" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-MEMWAKE-LIVENESS-019: the numeric latest non-self handoff outranks older clear handoffs", async () => {
    const root = fixture();
    const register = (sessionId: string, source: string) =>
      expect(
        registerClaudeWakeGenerationForSessionStart({ repoRoot: root, sessionId, source }),
      ).toEqual({
        ok: true,
      });
    try {
      register("session-s", "startup");
      register("session-t1", "startup");
      register("session-s", "resume");
      register("session-u1", "startup");
      register("session-s", "resume");
      register("session-v1", "startup");
      register("session-s", "resume");
      register("session-s", "compact");
      register("session-t2", "clear");
      register("session-s", "resume");
      register("session-u2", "startup");
      await expect(
        waitForClaudeMemory({
          repoRoot: root,
          sessionId: "session-s",
          pollIntervalMs: 10,
          maxWaitMs: 20,
        }),
      ).resolves.toEqual({ kind: "timeout" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
