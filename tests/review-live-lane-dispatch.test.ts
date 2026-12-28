import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { registerLiveReviewCommands } from "../src/cli/review-live.ts";
import { claudeWorkspaceId, waitForClaudeMemory } from "../src/runtime/claude-memory-wake.ts";
import { registerClaudeWakeGenerationForSessionStart } from "../src/runtime/claude-wake-session-start.ts";
import { resolveProjectMemoryRoot } from "../src/runtime/project-memory-root.ts";
import { prepareReviewFixtureRoot } from "./support/delegation-record-fixture.ts";

const head = "a".repeat(40);

function fixture(): { root: string; memoryPath: string } {
  const root = mkdtempSync(join(tmpdir(), "ut-review-live-lane-"));
  prepareReviewFixtureRoot(root, "fixture/review-live-lane");
  const memoryPath = join(root, ".ut-tdd", "memory", "feedback-d3a.md");
  mkdirSync(join(root, ".ut-tdd", "memory"), { recursive: true });
  writeFileSync(
    memoryPath,
    [
      "---",
      "memory_id: memory:d3a",
      "kind: feedback",
      'title: "D3a"',
      "tags: []",
      "updated_at: 2026-08-14T00:00:00.000Z",
      "---",
      "review task",
    ].join("\n"),
    "utf8",
  );
  return { root, memoryPath };
}

function inboxRoot(root: string): string {
  const project = resolveProjectMemoryRoot(root);
  if (!project.ok) throw new Error(project.reason);
  return join(project.runtimeBusRoot, "claude-memory-wake", "inbox");
}

describe("review live Claude lane dispatch", () => {
  it.each([
    true,
    false,
  ])("CANDIDATE-MEMWAKE-LIVENESS-013 U-MEMWAKE-007: delivers a lane wake with prior marker=%s", async (hasPriorMarker) => {
    const { root, memoryPath } = fixture();
    try {
      execFileSync("git", ["init", "-q"], { cwd: root });
      const targetWorkspaceId = claudeWorkspaceId(root);
      if (hasPriorMarker) {
        expect(
          registerClaudeWakeGenerationForSessionStart({
            repoRoot: root,
            sessionId: "claude-before-clear",
            source: "startup",
          }),
        ).toEqual({ ok: true });
      }
      const program = new Command().exitOverride();
      registerLiveReviewCommands(program.command("review"), {
        repoRoot: () => root,
        providerAvailable: () => true,
        validateReviewSubject: () => ({ ok: true }),
      });
      const originalWrite = process.stdout.write;
      const originalExitCode = process.exitCode;
      process.stdout.write = (() => true) as typeof process.stdout.write;
      try {
        await program.parseAsync([
          "node",
          "ut-tdd",
          "review",
          "live-dispatch",
          "--memory-id",
          "memory:d3a",
          "--memory-path",
          relative(root, memoryPath).replaceAll("\\", "/"),
          "--pr",
          "319",
          "--head",
          head,
          "--revision",
          "review-d3a-routing",
          "--author-family=codex",
          "--author-model=gpt-6-luna",
          "--json",
        ]);
      } finally {
        process.stdout.write = originalWrite;
        process.exitCode = originalExitCode;
      }

      const inbox = inboxRoot(root);
      const files = readdirSync(inbox).filter((name) => name.endsWith(".json"));
      expect(files).toHaveLength(1);
      const envelope = JSON.parse(readFileSync(join(inbox, files[0]), "utf8")) as Record<
        string,
        unknown
      >;
      expect(envelope).toMatchObject({
        targetWorkspaceId,
        target: { scope: "lane", provider: "claude" },
        exactHead: head,
        pr: 319,
      });
      const requests = readdirSync(join(root, ".ut-tdd", "review", "requests"));
      expect(requests).toHaveLength(1);
      const requestPath = join(root, ".ut-tdd", "review", "requests", requests[0]);
      const request = JSON.parse(readFileSync(requestPath, "utf8")) as { reviewRevision: string };
      expect(request.reviewRevision).toMatch(/^rv1-/);
      expect(envelope.reviewRevision).toBe(request.reviewRevision);

      expect(
        registerClaudeWakeGenerationForSessionStart({
          repoRoot: root,
          sessionId: "claude-after-clear",
          source: "clear",
        }),
      ).toEqual({ ok: true });
      await expect(
        waitForClaudeMemory({
          repoRoot: root,
          sessionId: "claude-after-clear",
          pollIntervalMs: 10,
          maxWaitMs: 200,
        }),
      ).resolves.toMatchObject({ kind: "delivered" });
      await expect(
        waitForClaudeMemory({
          repoRoot: root,
          sessionId: "claude-after-clear",
          pollIntervalMs: 10,
          maxWaitMs: 20,
        }),
      ).resolves.toEqual({ kind: "timeout" });

      const requestIdentity = statSync(requestPath, { bigint: true });
      const envelopeIdentity = statSync(envelope.requestPath as string, { bigint: true });
      expect({ dev: envelopeIdentity.dev, ino: envelopeIdentity.ino }).toEqual({
        dev: requestIdentity.dev,
        ino: requestIdentity.ino,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
