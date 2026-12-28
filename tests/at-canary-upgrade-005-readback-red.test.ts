/** Synthetic host and on-disk receipts for the candidate E4 readback contract. */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeAt005Fixture } from "./support/at-canary-upgrade-005.ts";
import {
  E4_SLOTS,
  evidenceObjects,
  filesNamed,
  installReceiptWritingHost,
} from "./support/at-canary-upgrade-005-readback.ts";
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
  runAt005Cli: (
    args: string[],
    deps: unknown,
    streams: {
      stdout: { write: (value: string) => void };
      stderr: { write: (value: string) => void };
    },
  ) => Promise<number>;
  runAt005Phases: (options: unknown, deps: unknown) => Promise<RunnerResult>;
};

const moduleName = "../scripts/at-canary-upgrade-005.mjs";
const runner: Runner = await import(moduleName);
const publicScriptPath = join(headSnapshotRoot(), "dev/scripts/at-canary-upgrade-005.mjs");

describe("CANDIDATE-U-HFACC-024: E4 receipt readback fixtures", () => {
  it("public --config rejects a missing config before acceptance side effects", () => {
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
      expect(child.stderr).toBe("E4 config file does not exist.\n");
      expect(child.stdout).toBe("");
      expect(readdirSync(tempRoot)).toEqual([]);
    } finally {
      removeTestTree(tempRoot);
    }
  });

  it("runs a trusted config through the connected CLI and emits one result", async () => {
    const root = mkdtempSync(join(tmpdir(), "ut-e4-cli-connected-"));
    try {
      const fixture = makeAt005Fixture();
      const config = join(root, "config.json");
      writeFileSync(config, JSON.stringify({ ...fixture.options, evidenceRoot: root }));
      installReceiptWritingHost(fixture, root, { kind: "none" });
      const stdout: string[] = [];
      const stderr: string[] = [];
      const ports = { runHost: fixture.deps.runHost, upgrade: fixture.deps.upgrade };
      const exitCode = await runner.runAt005Cli(["--config", config], ports, {
        stdout: { write: (value) => void stdout.push(value) },
        stderr: { write: (value) => void stderr.push(value) },
      });
      expect(exitCode).toBe(0);
      expect(stderr).toEqual([]);
      expect(stdout).toHaveLength(1);
      expect(JSON.parse(stdout[0]).evidence.runs).toHaveLength(4);
      const reservationDir = readdirSync(root).find((name) => name.startsWith("reservations-"));
      expect(typeof reservationDir).toBe("string");
      const retry: string[] = [];
      const retryCode = await runner.runAt005Cli(
        ["--config", config],
        {
          ...ports,
          runHost: async () => {
            throw new Error("a previously reserved run must not launch another host");
          },
        },
        { stdout: { write: (value) => void retry.push(value) }, stderr: { write: () => {} } },
      );
      expect(retryCode).toBe(1);
      expect(retry).toHaveLength(1);
      expect(JSON.parse(retry[0]).failures).toEqual(["start_reservation_failed:before"]);
      expect(readdirSync(join(root, reservationDir ?? ""))).toEqual([
        "1.json",
        "2.json",
        "3.json",
        "4.json",
      ]);
    } finally {
      removeTestTree(root);
    }
  });

  it("keeps the reservation and starts no host if phase evidence cannot be prepared", async () => {
    const root = mkdtempSync(join(tmpdir(), "ut-e4-evidence-root-invalid-"));
    try {
      const fixture = makeAt005Fixture();
      let launches = 0;
      const result = await runner.runAt005Phases(
        { ...fixture.options, evidenceRoot: join(root, "missing") },
        {
          ...fixture.deps,
          runHost: async () => {
            launches += 1;
            throw new Error("unexpected host launch");
          },
        },
      );
      expect(result.ok).toBe(false);
      expect(result.failures).toEqual(["e4_run_invalid:before:evidenceDir"]);
      expect(result.evidence.reservations).toEqual([{ phase: "before", ordinal: 1 }]);
      expect(result.evidence.runs).toEqual([]);
      expect(launches).toBe(0);
    } finally {
      removeTestTree(root);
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

  it("reads 16 runner-owned physical receipts for all four phases and fixed slots", async () => {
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

  it.each([
    ["missing", "e4_run_missing:warm1"],
    ["json", "e4_run_invalid:warm1:json"],
    ["field", "e4_run_invalid:warm1:runId"],
    ["reservation", "e4_run_reservation_mismatch:warm1:runId"],
  ])("classifies a %s manifest after the host returns", async (mutation, failure) => {
    const root = mkdtempSync(join(tmpdir(), "ut-e4-manifest-mutation-"));
    try {
      const fixture = makeAt005Fixture();
      const physical = installReceiptWritingHost(fixture, root, { kind: "none" });
      const runHost = fixture.deps.runHost;
      fixture.deps.runHost = async (request) => {
        const host = await runHost(request);
        if (request.phase !== "warm1") return host;
        const path = physical.observedManifests.at(-1)?.path;
        if (!path) throw new Error("warm1 manifest required");
        if (mutation === "missing") {
          unlinkSync(path);
        } else if (mutation === "json") {
          writeFileSync(path, "{");
        } else {
          const manifest = JSON.parse(readFileSync(path, "utf8"));
          manifest.runId = mutation === "field" ? null : "different-run";
          writeFileSync(path, JSON.stringify(manifest));
        }
        return host;
      };
      const result = await runner.runAt005Phases(
        { ...fixture.options, evidenceRoot: root },
        fixture.deps,
      );
      expect(result.ok).toBe(false);
      expect(result.failures).toEqual([failure]);
      expect(result.evidence.runs.map(({ phase }) => phase)).toEqual(["before", "cold", "warm1"]);
    } finally {
      removeTestTree(root);
    }
  });

  it("classifies one omitted physical receipt and retains earlier evidence", async () => {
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

  it.each([
    ["duplicate", "guard_receipt_duplicate:warm1:warm1-tool-1"],
    ["unexpected", "guard_receipt_unexpected:warm1"],
    ["identity", "guard_receipt_identity_mismatch:warm1:warm1-tool-1:runId"],
    ["result", "guard_result_mismatch:warm1:warm1-tool-1:message"],
    ["invalid", "guard_receipt_invalid:warm1:warm1-tool-1:elapsedMs"],
  ])("rejects a %s guard receipt", async (mutation, failure) => {
    const root = mkdtempSync(join(tmpdir(), "ut-e4-receipt-mutation-"));
    try {
      const fixture = makeAt005Fixture();
      const physical = installReceiptWritingHost(fixture, root, { kind: "none" });
      const runHost = fixture.deps.runHost;
      fixture.deps.runHost = async (request) => {
        const host = await runHost(request);
        if (request.phase !== "warm1") return host;
        const path = physical.receiptPaths.find((candidate) => {
          const row = JSON.parse(readFileSync(candidate, "utf8"));
          return row.toolUseId === "warm1-tool-1";
        });
        if (!path) throw new Error("warm1 receipt required");
        const row = JSON.parse(readFileSync(path, "utf8"));
        if (mutation === "duplicate" || mutation === "unexpected") {
          if (mutation === "unexpected") row.toolUseId = "unobserved-tool";
          writeFileSync(join(dirname(path), "extra.json"), JSON.stringify(row));
        } else {
          if (mutation === "identity") row.runId = "different-run";
          if (mutation === "result") row.message = "unrelated result";
          if (mutation === "invalid") row.elapsedMs = -1;
          writeFileSync(path, JSON.stringify(row));
        }
        return host;
      };
      const result = await runner.runAt005Phases(
        { ...fixture.options, evidenceRoot: root },
        fixture.deps,
      );
      expect(result.ok).toBe(false);
      expect(result.failures).toEqual([failure]);
      expect(result.evidence.runs.map(({ phase }) => phase)).toEqual(["before", "cold", "warm1"]);
    } finally {
      removeTestTree(root);
    }
  });

  it.each([
    ["wrong tool", "e4_operation_mismatch:warm1:edit_allow:warm1-tool-1"],
    ["unrelated tool", "e4_operation_missing:warm1:edit_allow"],
  ])("classifies %s independently of the missing slot", async (mutation, failure) => {
    const root = mkdtempSync(join(tmpdir(), "ut-e4-slot-mismatch-"));
    try {
      const fixture = makeAt005Fixture();
      installReceiptWritingHost(fixture, root, { kind: "none" });
      const runHost = fixture.deps.runHost;
      fixture.deps.runHost = async (request) => {
        const host = await runHost(request);
        if (request.phase !== "warm1") return host;
        host.stdout = host.stdout
          .trimEnd()
          .split("\n")
          .map((line) => {
            const event = JSON.parse(line);
            for (const block of event.message?.content ?? []) {
              if (block.type !== "tool_use" || block.id !== "warm1-tool-1") continue;
              block.name = "Read";
              if (mutation === "unrelated tool") block.input = { file_path: "C:/unrelated.txt" };
            }
            return JSON.stringify(event);
          })
          .join("\n");
        return host;
      };
      const result = await runner.runAt005Phases(
        { ...fixture.options, evidenceRoot: root },
        fixture.deps,
      );
      expect(result.ok).toBe(false);
      expect(result.failures).toEqual([failure]);
    } finally {
      removeTestTree(root);
    }
  });

  it("classifies one missing fixed operation slot and retains earlier evidence", async () => {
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
