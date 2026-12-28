import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { MemoryEntry } from "../src/memory/index.ts";
import {
  buildClaudeProviderInboxEntry,
  claudeWorkspaceId,
  publishClaudeInboxEntry,
  waitForClaudeMemory,
} from "../src/runtime/claude-memory-wake.ts";
import { registerClaudeWakeGenerationForSessionStart } from "../src/runtime/claude-wake-session-start.ts";
import { resolveProjectMemoryRoot } from "../src/runtime/project-memory-root.ts";
import { seedFixtureTemplate } from "./support/claude-memory-wake-fixture.ts";

const CHILD = resolve("dev/tests/support/claude-wake-activation-child.mjs");
const wakeFixture = seedFixtureTemplate(
  "fixture/claude-wake-concurrent-activation",
  "ut-tdd-claude-wake-concurrent",
);
const memory: MemoryEntry = {
  memory_id: "memory:project:concurrent-activation",
  kind: "project",
  title: "concurrent activation",
  body: "同時に始まった登録の後の通知。",
  tags: ["claude"],
  source_path: ".ut-tdd/memory/project-concurrent-activation.md",
  updated_at: "2026-12-24T09:00:00.000Z",
  content_hash: "a".repeat(64),
};

function setup() {
  const repoRoot = wakeFixture.copy();
  const project = resolveProjectMemoryRoot(repoRoot);
  if (!project.ok) throw new Error(project.reason);
  const root = join(project.runtimeBusRoot, "claude-memory-wake");
  mkdirSync(root, { recursive: true });
  return { repoRoot, root, project };
}

/** 登録を `step` で止めた別 process を返す。止まったことを確かめてから返る。 */
async function holdActivation(input: {
  readonly root: string;
  readonly workspaceId: string;
  readonly step: string;
  readonly holdMs: number | "manual";
  readonly source?: string;
}): Promise<{
  readonly child: ChildProcess;
  readonly output: () => string;
  readonly release: () => void;
}> {
  const child = spawn(
    process.execPath,
    [
      CHILD,
      input.root,
      input.workspaceId,
      "window-a",
      input.step,
      String(input.holdMs),
      input.source ?? "startup",
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  let output = "";
  await new Promise<void>((held, reject) => {
    child.once("exit", () => reject(new Error(`child exited before holding: ${output}`)));
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.includes('"held"')) held();
    });
  });
  return { child, output: () => output, release: () => child.stdin?.write("x") };
}

const markers = (root: string): string[] =>
  readdirSync(root).filter((name) => name.endsWith(".generation"));

describe("Claude HARNESS memory wake concurrent activation", () => {
  it.each([
    { step: "journal_planned", previous: false },
    { step: "previous_superseded", previous: true },
  ])("CANDIDATE-MEMWAKE-LIVENESS-020: registration during $step leaves one marker", async ({
    step,
    previous,
  }) => {
    const { repoRoot, root, project } = setup();
    try {
      if (previous)
        expect(
          registerClaudeWakeGenerationForSessionStart({ repoRoot, sessionId: "window-0" }),
        ).toEqual({ ok: true });
      const held = await holdActivation({
        root,
        workspaceId: project.projectNamespace,
        step,
        holdMs: 500,
      });
      const closed = once(held.child, "close");
      const second = registerClaudeWakeGenerationForSessionStart({
        repoRoot,
        sessionId: "window-b",
        source: "startup",
      });
      await closed;
      expect(second).toEqual({ ok: true });
      expect(held.output()).toContain('{"kind":"done","ok":true}');
      expect(markers(root)).toEqual(["window-b.generation"]);
      expect(readdirSync(root).filter((name) => name.endsWith(".db"))).toEqual([]);

      publishClaudeInboxEntry(
        repoRoot,
        buildClaudeProviderInboxEntry({
          memory,
          projectId: project.projectId,
          operationId: "concurrent-activation",
          workspaceId: claudeWorkspaceId(repoRoot),
          producer: { provider: "codex", sessionId: "producer" },
          target: { scope: "lane", provider: "claude" },
        }),
      );
      const stop = () =>
        waitForClaudeMemory({
          repoRoot,
          sessionId: "window-b",
          pollIntervalMs: 10,
          maxWaitMs: 200,
        });
      await expect(stop()).resolves.toMatchObject({ kind: "delivered" });
      await expect(stop()).resolves.toEqual({ kind: "timeout" });
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-MEMWAKE-LIVENESS-020: a killed registration is taken over", async () => {
    const { repoRoot, root, project } = setup();
    try {
      const held = await holdActivation({
        root,
        workspaceId: project.projectNamespace,
        step: "marker_written",
        holdMs: 30_000,
      });
      const closed = once(held.child, "close");
      held.child.kill("SIGKILL");
      await closed;
      expect(
        registerClaudeWakeGenerationForSessionStart({ repoRoot, sessionId: "window-b" }),
      ).toEqual({ ok: true });
      expect(markers(root)).toEqual(["window-b.generation"]);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it.each([
    { left: "no owner record", owner: undefined },
    { left: "an empty owner record", owner: "" },
    {
      left: "a reused pid",
      owner: JSON.stringify({ pid: process.pid, host: hostname(), token: "left" }),
    },
    {
      left: "another host name",
      owner: JSON.stringify({ pid: process.pid, host: `${hostname()}-old`, token: "left" }),
    },
  ])("CANDIDATE-MEMWAKE-LIVENESS-021: a lock directory left with $left does not stop registration", ({
    owner,
  }) => {
    const { repoRoot, root } = setup();
    try {
      const left = join(root, "activation.lock");
      mkdirSync(left);
      if (owner !== undefined) writeFileSync(join(left, "owner-0.json"), owner);
      expect(
        registerClaudeWakeGenerationForSessionStart({ repoRoot, sessionId: "window-b" }),
      ).toEqual({ ok: true });
      expect(markers(root)).toEqual(["window-b.generation"]);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-MEMWAKE-LIVENESS-021: a registration held past the wait limit stays intact", async () => {
    const { repoRoot, root, project } = setup();
    try {
      const held = await holdActivation({
        root,
        workspaceId: project.projectNamespace,
        step: "marker_written",
        holdMs: "manual",
      });
      const closed = once(held.child, "close");
      const register = () =>
        registerClaudeWakeGenerationForSessionStart({ repoRoot, sessionId: "window-b" });
      try {
        expect(register()).toEqual({ ok: false, reason: "activation_busy" });
        expect(markers(root)).toEqual(["window-a.generation"]);
        expect(readdirSync(root).filter((name) => name.endsWith(".db"))).toEqual([]);
      } finally {
        held.release();
      }
      await closed;
      expect(register()).toEqual({ ok: true });
      expect(markers(root)).toEqual(["window-b.generation"]);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  }, 20_000);

  it("CANDIDATE-MEMWAKE-LIVENESS-022: a Stop during a clear registration does not take over", async () => {
    const { repoRoot, root, project } = setup();
    try {
      expect(
        registerClaudeWakeGenerationForSessionStart({ repoRoot, sessionId: "window-0" }),
      ).toEqual({ ok: true });
      const held = await holdActivation({
        root,
        workspaceId: project.projectNamespace,
        step: "journal_planned",
        holdMs: 500,
        source: "clear",
      });
      const closed = once(held.child, "close");
      const stopped = await waitForClaudeMemory({
        repoRoot,
        sessionId: "window-0",
        pollIntervalMs: 10,
        maxWaitMs: 200,
      });
      await closed;
      expect(stopped).toEqual({ kind: "superseded" });
      expect(markers(root)).toEqual(["window-a.generation"]);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});
