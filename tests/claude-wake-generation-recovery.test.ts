import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  activateClaudeWakeGeneration,
  inspectClaudeWakeGeneration,
} from "../src/runtime/claude-wake-generation-upgrade.ts";
import {
  createWakeGenerationFixture,
  removeWakeGenerationFixture,
} from "./support/claude-wake-generation-fixture.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const workspaceId = "a".repeat(64);
const runtimeSourceRevision = "1".repeat(40);

describe("Claude wake generation recovery", () => {
  it("CANDIDATE-MEMWAKE-LIVENESS-020: skips a low epoch planned journal without reading journal contents", () => {
    const root = createWakeGenerationFixture();
    try {
      expect(
        activateClaudeWakeGeneration({
          root,
          sessionId: "initial",
          workspaceId,
          generation: "generation-1",
          runtimeSourceRevision,
          leaseToken: "lease-initial",
        }).ok,
      ).toBe(true);
      const journalRoot = join(root, "activation-journal");
      mkdirSync(join(journalRoot, "0-unreadable.json"));
      const oldJournalPath = join(journalRoot, "0-old-planned.json");
      writeFileSync(
        oldJournalPath,
        JSON.stringify({
          state: "planned",
          workspaceId,
          sessionId: "stale",
          generation: "stale-generation",
          authorityEpoch: 0,
          previousMarkerName: "missing.generation",
          previousAuthorityBytes: null,
        }),
      );
      const activated = activateClaudeWakeGeneration({
        root,
        sessionId: "next",
        workspaceId,
        generation: "generation-2",
        runtimeSourceRevision,
        leaseToken: "lease-next",
      });
      expect(activated.ok).toBe(true);
      expect(inspectClaudeWakeGeneration(root, workspaceId)).toMatchObject({
        ok: true,
        authorityEpoch: 2,
      });
      expect(JSON.parse(readFileSync(oldJournalPath, "utf8")).state).toBe("planned");
    } finally {
      removeWakeGenerationFixture(root);
    }
  });

  it("CANDIDATE-MEMWAKE-LIVENESS-020: rolls back when both previous marker locations are missing", () => {
    const root = createWakeGenerationFixture();
    try {
      expect(
        activateClaudeWakeGeneration({
          root,
          sessionId: "previous",
          workspaceId,
          generation: "generation-previous",
          runtimeSourceRevision,
          leaseToken: "lease-previous",
        }).ok,
      ).toBe(true);
      expect(() =>
        activateClaudeWakeGeneration({
          root,
          sessionId: "interrupted",
          workspaceId,
          generation: "generation-interrupted",
          runtimeSourceRevision,
          leaseToken: "lease-interrupted",
          beforeStep: (step) => {
            if (step === "journal_planned") throw new Error("injected_planned_crash");
          },
        }),
      ).toThrow("injected_planned_crash");
      rmSync(join(root, "previous.generation"), { force: true });
      rmSync(join(root, "capabilities", "previous.capability.json"), { force: true });

      const recovered = activateClaudeWakeGeneration({
        root,
        sessionId: "next",
        workspaceId,
        generation: "generation-next",
        runtimeSourceRevision,
        leaseToken: "lease-next",
      });
      expect(recovered.ok).toBe(true);
      expect(inspectClaudeWakeGeneration(root, workspaceId)).toMatchObject({
        ok: true,
        authority: { sessionId: "next" },
      });
      const journal = JSON.parse(
        readFileSync(join(root, "activation-journal", "2-interrupted.json"), "utf8"),
      );
      expect(journal.state).toBe("rolled_back");
    } finally {
      removeWakeGenerationFixture(root);
    }
  });

  it("CANDIDATE-MEMWAKE-LIVENESS-021: registers with a workspace path longer than 200 characters", () => {
    const parent = createWakeGenerationFixture();
    const root = join(parent, "a".repeat(60), "b".repeat(60), "c".repeat(60));
    mkdirSync(root, { recursive: true });
    try {
      expect(root.length).toBeGreaterThan(200);
      expect(
        activateClaudeWakeGeneration({
          root,
          sessionId: "long-path-session",
          workspaceId,
          generation: "generation-long-path",
          runtimeSourceRevision,
          leaseToken: "lease-long-path",
        }).ok,
      ).toBe(true);
      expect(inspectClaudeWakeGeneration(root, workspaceId)).toMatchObject({
        ok: true,
        authority: { sessionId: "long-path-session" },
      });
    } finally {
      removeWakeGenerationFixture(root);
      removeTestTree(parent);
    }
  });
});
