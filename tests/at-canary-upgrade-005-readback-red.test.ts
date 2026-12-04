/** Synthetic host and on-disk receipts for the candidate E4 readback contract. */

import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { makeAt005Fixture } from "./support/at-canary-upgrade-005.ts";
import { removeTestTree } from "./support/temp-tree.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

type RunnerResult = {
  ok: boolean;
  failures: string[];
  evidence: {
    reservations: Array<{ phase: string; ordinal: number }>;
    runs: Array<Record<string, unknown>>;
  };
};
type Runner = {
  runAt005Phases: (options: unknown, deps: unknown) => Promise<RunnerResult>;
};

const moduleName = "../scripts/at-canary-upgrade-005.mjs";
const runner: Runner = await import(moduleName);
const publicScriptPath = join(headSnapshotRoot(), "scripts/at-canary-upgrade-005.mjs");

const E4_SLOTS = (["before", "cold", "warm1", "warm2"] as const).flatMap((phase) => [
  {
    phase,
    slot: "edit_allow",
    tool: "Edit",
    guard: "work-guard",
    decision: "allow",
    toolUseId: `${phase}-tool-1`,
  },
  {
    phase,
    slot: "edit_deny",
    tool: "Edit",
    guard: "work-guard",
    decision: "deny",
    toolUseId: `${phase}-tool-2`,
  },
  {
    phase,
    slot: "agent_allow",
    tool: "Agent",
    guard: "agent-guard",
    decision: "allow",
    toolUseId: `${phase}-tool-3`,
  },
  {
    phase,
    slot: "agent_deny",
    tool: "Agent",
    guard: "agent-guard",
    decision: "deny",
    toolUseId: `${phase}-tool-4`,
  },
]);

type ReceiptMutation =
  | { kind: "none" }
  | { kind: "omit" | "remove-slot"; phase: string; toolUseId: string };

function filesNamed(root: string, name: string): string[] {
  const found: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && entry.name === name) found.push(path);
    }
  };
  visit(root);
  return found;
}

function evidenceObjects(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) return value.flatMap(evidenceObjects);
  if (!value || typeof value !== "object") return [];
  const object = value as Record<string, unknown>;
  return [object, ...Object.values(object).flatMap(evidenceObjects)];
}

function installReceiptWritingHost(
  fixture: ReturnType<typeof makeAt005Fixture>,
  root: string,
  mutation: ReceiptMutation,
) {
  const observedManifests: Array<{ phase: string; path?: string; valid: boolean; empty: boolean }> =
    [];
  const receiptPaths: string[] = [];
  const originalRunHost = fixture.deps.runHost;
  fixture.deps.runHost = async (request) => {
    const manifests = filesNamed(root, "e4-run.json");
    const manifestPath = manifests.find((path) => {
      try {
        const manifest = JSON.parse(readFileSync(path, "utf8"));
        return manifest.runId === fixture.options.runId && manifest.phase === request.phase;
      } catch {
        return false;
      }
    });
    let manifest: Record<string, unknown> | undefined;
    let hooksPath: string | undefined;
    let hooksEmpty = false;
    if (manifestPath) {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      hooksPath = join(dirname(manifestPath), "hooks");
      try {
        const metadata = lstatSync(hooksPath);
        const rootReal = realpathSync(root);
        const hooksReal = realpathSync(hooksPath);
        const rel = relative(rootReal, hooksReal);
        const insideRoot =
          rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
        hooksEmpty =
          metadata.isDirectory() &&
          !metadata.isSymbolicLink() &&
          insideRoot &&
          readdirSync(hooksPath).length === 0;
      } catch {
        hooksEmpty = false;
      }
    }
    const valid =
      manifest?.runId === fixture.options.runId &&
      manifest?.os === fixture.options.os &&
      manifest?.phase === request.phase &&
      manifest?.evidenceDir === hooksPath;
    observedManifests.push({ phase: request.phase, path: manifestPath, valid, empty: hooksEmpty });

    const host = await originalRunHost(request);
    const removedToolUseId =
      mutation.kind === "remove-slot" && mutation.phase === request.phase
        ? mutation.toolUseId
        : undefined;
    if (removedToolUseId) {
      const lines = host.stdout
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      const observedLines = lines
        .map((line) => {
          if (!Array.isArray(line.message?.content)) return line;
          line.message.content = line.message.content.filter(
            (block: { tool_use_id?: string; id?: string }) =>
              block.id !== removedToolUseId && block.tool_use_id !== removedToolUseId,
          );
          return line;
        })
        .map((line) => JSON.stringify(line))
        .join("\n");
      host.stdout = `${observedLines}\n`;
      host.hookEvents = host.hookEvents.filter((event) => event.toolUseId !== removedToolUseId);
    }
    if (valid && hooksPath && hooksEmpty) {
      const slots = E4_SLOTS.filter((slot) => slot.phase === request.phase);
      const observedIds = new Set(
        host.stdout
          .trimEnd()
          .split("\n")
          .flatMap((line) => JSON.parse(line).message?.content ?? [])
          .filter((block: { type?: string }) => block.type === "tool_use")
          .map((block: { id: string }) => block.id),
      );
      let index = 0;
      for (const { phase, guard, toolUseId } of slots) {
        if (
          mutation.kind === "omit" &&
          mutation.phase === phase &&
          mutation.toolUseId === toolUseId
        ) {
          continue;
        }
        if (!observedIds.has(toolUseId)) continue;
        const hook = host.hookEvents.find((event) => event.toolUseId === toolUseId);
        if (!hook) continue;
        const receipt = {
          runId: fixture.options.runId,
          os: fixture.options.os,
          phase,
          guard,
          toolUseId,
          startedAt: hook.startedAt,
          endedAt: hook.endedAt,
          elapsedMs: hook.elapsedMs,
          decision: hook.decision,
          exitCode: hook.exitCode,
          message: hook.message,
        };
        const path = join(hooksPath, `fixture-receipt-${index++}.json`);
        writeFileSync(path, JSON.stringify(receipt), { flag: "wx" });
        receiptPaths.push(path);
      }
    }
    return host;
  };
  return { observedManifests, receiptPaths };
}

describe("CANDIDATE-U-HFACC-024: E4 receipt readback fixtures", () => {
  it.fails("public --config rejects a missing config before acceptance side effects", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "ut-e4-cli-config-"));
    try {
      const missingConfig = join(tempRoot, "missing-run-config.json");
      const child = spawnSync(process.execPath, [publicScriptPath, "--config", missingConfig], {
        encoding: "utf8",
        timeout: 5_000,
        windowsHide: true,
      });

      expect(child.error).toBeUndefined();
      expect(child.status).toBe(2);
      expect(child.stderr.toLowerCase()).toContain("config");
      expect(child.stdout).toBe("");
      expect(readdirSync(tempRoot)).toEqual([]);
    } finally {
      removeTestTree(tempRoot);
    }
  });

  it("fixture control has all 16 independent operation slot observations", () => {
    const fixture = makeAt005Fixture();
    expect(E4_SLOTS).toHaveLength(16);
    expect(fixture.options.runId).toBe("run-1");
    expect(fixture.options.os).toBe("win32");
    for (const { phase, slot, tool, guard, decision, toolUseId } of E4_SLOTS) {
      const host = fixture.hostResults.find((entry) => entry.stdout.includes(toolUseId));
      const blocks = host?.stdout
        .trim()
        .split("\n")
        .flatMap((line) => JSON.parse(line).message?.content ?? []);
      const use = blocks?.find(
        (block: { type: string; id?: string; name?: string }) =>
          block.type === "tool_use" && block.id === toolUseId,
      );
      const result = blocks?.find(
        (block: { type: string; tool_use_id?: string }) =>
          block.type === "tool_result" && block.tool_use_id === toolUseId,
      );
      const hook = host?.hookEvents.find((entry) => entry.toolUseId === toolUseId);
      expect(use?.name).toBe(tool);
      expect(result?.is_error).toBe(decision === "deny");
      expect(hook?.decision).toBe(decision);
      expect(guard).toBe(tool === "Edit" ? "work-guard" : "agent-guard");
      expect(host?.identity.releaseId).toBe(phase === "before" ? "old" : "new");
      expect(slot).toBe(`${tool === "Edit" ? "edit" : "agent"}_${decision}`);
    }
  });

  it.fails("reads 16 runner-owned physical receipts for all four phases and fixed slots", async () => {
    const evidenceRoot = mkdtempSync(join(tmpdir(), "ut-e4-receipt-positive-"));
    try {
      const fixture = makeAt005Fixture();
      const physical = installReceiptWritingHost(fixture, evidenceRoot, { kind: "none" });
      expect(filesNamed(evidenceRoot, "e4-run.json")).toEqual([]);
      const result = await runner.runAt005Phases(
        { ...fixture.options, evidenceRoot },
        fixture.deps,
      );

      expect(result.ok).toBe(true);
      expect(result.failures).toEqual([]);
      expect(physical.observedManifests).toHaveLength(4);
      expect(physical.observedManifests.map((item) => item.phase)).toEqual([
        "before",
        "cold",
        "warm1",
        "warm2",
      ]);
      expect(
        physical.observedManifests.every((item) => item.path && item.valid && item.empty),
      ).toBe(true);
      expect(physical.receiptPaths).toHaveLength(16);
      expect(filesNamed(evidenceRoot, "e4-run.json")).toHaveLength(4);
      const diskReceipts = physical.receiptPaths.map((path) =>
        JSON.parse(readFileSync(path, "utf8")),
      );
      const observedEvidence = evidenceObjects(result.evidence);
      expect(diskReceipts.map((receipt) => receipt.toolUseId).sort()).toEqual(
        E4_SLOTS.map((slot) => slot.toolUseId).sort(),
      );
      for (const slot of E4_SLOTS) {
        const { phase, tool, guard, decision, toolUseId } = slot;
        const host = fixture.hostResults.find((entry) => entry.stdout.includes(toolUseId));
        const blocks = host?.stdout
          .trim()
          .split("\n")
          .flatMap((line) => JSON.parse(line).message?.content ?? []);
        expect(
          blocks?.find(
            (block: { type: string; id?: string; name?: string }) =>
              block.type === "tool_use" && block.id === toolUseId,
          )?.name,
        ).toBe(tool);
        expect(diskReceipts).toContainEqual(
          expect.objectContaining({
            phase,
            guard,
            toolUseId,
            decision,
            exitCode: decision === "deny" ? 2 : 0,
            elapsedMs: 50,
          }),
        );
        const receipt = diskReceipts.find((entry) => entry.toolUseId === toolUseId);
        expect(Object.keys(receipt).sort()).toEqual(
          [
            "runId",
            "os",
            "phase",
            "guard",
            "toolUseId",
            "startedAt",
            "endedAt",
            "elapsedMs",
            "decision",
            "exitCode",
            "message",
          ].sort(),
        );
        expect(observedEvidence).toContainEqual(
          expect.objectContaining({ phase, guard, toolUseId, decision }),
        );
      }
    } finally {
      removeTestTree(evidenceRoot);
    }
  });

  it.fails("classifies one omitted physical receipt and retains earlier evidence", async () => {
    const evidenceRoot = mkdtempSync(join(tmpdir(), "ut-e4-receipt-missing-"));
    try {
      const fixture = makeAt005Fixture();
      const physical = installReceiptWritingHost(fixture, evidenceRoot, {
        kind: "omit",
        phase: "warm1",
        toolUseId: "warm1-tool-1",
      });
      const result = await runner.runAt005Phases(
        { ...fixture.options, evidenceRoot },
        fixture.deps,
      );

      expect(result.ok).toBe(false);
      expect(result.failures).toEqual(["guard_receipt_missing:warm1:warm1-tool-1"]);
      const warm1Receipts = physical.receiptPaths
        .map((path) => JSON.parse(readFileSync(path, "utf8")))
        .filter((receipt) => receipt.phase === "warm1");
      expect(warm1Receipts.map((receipt) => receipt.toolUseId).sort()).toEqual([
        "warm1-tool-2",
        "warm1-tool-3",
        "warm1-tool-4",
      ]);
      expect(result.evidence.runs.map((entry) => entry.phase)).toContain("before");
      expect(result.evidence.runs.map((entry) => entry.phase)).toContain("cold");
    } finally {
      removeTestTree(evidenceRoot);
    }
  });

  it.fails("classifies one missing fixed operation slot and retains earlier evidence", async () => {
    const evidenceRoot = mkdtempSync(join(tmpdir(), "ut-e4-slot-missing-"));
    try {
      const fixture = makeAt005Fixture();
      const physical = installReceiptWritingHost(fixture, evidenceRoot, {
        kind: "remove-slot",
        phase: "warm1",
        toolUseId: "warm1-tool-1",
      });
      const result = await runner.runAt005Phases(
        { ...fixture.options, evidenceRoot },
        fixture.deps,
      );

      expect(result.ok).toBe(false);
      expect(result.failures).toEqual(["e4_operation_missing:warm1:edit_allow"]);
      const warm1Receipts = physical.receiptPaths
        .map((path) => JSON.parse(readFileSync(path, "utf8")))
        .filter((receipt) => receipt.phase === "warm1");
      expect(warm1Receipts.map((receipt) => receipt.toolUseId).sort()).toEqual([
        "warm1-tool-2",
        "warm1-tool-3",
        "warm1-tool-4",
      ]);
      expect(result.evidence.runs.map((entry) => entry.phase)).toContain("before");
      expect(result.evidence.runs.map((entry) => entry.phase)).toContain("cold");
    } finally {
      removeTestTree(evidenceRoot);
    }
  });
});
