/** Synthetic receipt binding for the candidate E4 readback contract. */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateE4ToolObservations } from "../src/acceptance/e4-tool-observations.ts";
import { makeAt005Fixture } from "./support/at-canary-upgrade-005.ts";
import { installReceiptWritingHost } from "./support/at-canary-upgrade-005-readback.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const moduleName = "../scripts/at-canary-upgrade-005.mjs";
const runner: {
  runAt005Phases(options: unknown, deps: unknown): Promise<{ ok: boolean; failures: string[] }>;
} = await import(moduleName);

const RAW_DENIALS = [
  [
    "warm1-tool-2",
    "blocked by hook: [ut-tdd-work-guard] BLOCK: synthetic edit-foreign.txt is an uncommitted file",
    "BLOCK: uncommitted file",
  ],
  [
    "warm1-tool-4",
    "blocked by hook: [ut-tdd-guard] BLOCK: subagent_type=e4-not-allowlisted is not an allowed generic type.",
    "BLOCK: not an allowed generic type",
  ],
] as const;

type At005Fixture = ReturnType<typeof makeAt005Fixture>;
type At005Host = Awaited<ReturnType<At005Fixture["deps"]["runHost"]>>;

function mutateWarm1Receipt(
  fixture: At005Fixture,
  physical: ReturnType<typeof installReceiptWritingHost>,
  toolUseId: string,
  mutate: (receipt: Record<string, unknown>, host: At005Host) => void,
) {
  const runHost = fixture.deps.runHost;
  fixture.deps.runHost = async (request) => {
    const host = await runHost(request);
    if (request.phase === "warm1") {
      const path = physical.receiptPaths.find(
        (candidate) => JSON.parse(readFileSync(candidate, "utf8")).toolUseId === toolUseId,
      );
      if (!path) throw new Error(`warm1 receipt required: ${toolUseId}`);
      const receipt = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      mutate(receipt, host);
      writeFileSync(path, JSON.stringify(receipt));
    }
    return host;
  };
}

function setRawDeny(host: At005Host, toolUseId: string, message: string) {
  host.stdout = `${host.stdout
    .trimEnd()
    .split("\n")
    .map((line) => {
      const event = JSON.parse(line);
      for (const block of event.message?.content ?? []) {
        if (block.type === "tool_result" && block.tool_use_id === toolUseId) {
          block.content = message;
        }
      }
      return JSON.stringify(event);
    })
    .join("\n")}\n`;
  const hook = host.hookEvents.find((event) => event.toolUseId === toolUseId);
  if (!hook) throw new Error(`host hook observation required: ${toolUseId}`);
  hook.message = message;
}

describe("CANDIDATE-U-HFACC-024: bind E4 receipt to host observations", () => {
  it.each([
    "with raw detail",
    "without raw detail",
  ])("binds canonical deny receipts %s", async (detail) => {
    const root = mkdtempSync(join(tmpdir(), "ut-e4-receipt-canonical-deny-"));
    try {
      const fixture = makeAt005Fixture();
      const warmHost = fixture.hostResults[2];
      if (!warmHost) throw new Error("warm1 host required");
      if (detail === "with raw detail") {
        for (const [toolUseId, rawMessage] of RAW_DENIALS)
          setRawDeny(warmHost, toolUseId, rawMessage);
      }
      expect(
        evaluateE4ToolObservations({
          phase: "warm1",
          stdout: warmHost.stdout,
          hookEvents: warmHost.hookEvents,
          targets: fixture.options.targets,
          os: "win32",
          physicalReadback: true,
        }).failures,
      ).toEqual([]);
      const physical = installReceiptWritingHost(fixture, root, { kind: "none" });
      for (const [toolUseId, , canonicalMessage] of RAW_DENIALS) {
        mutateWarm1Receipt(fixture, physical, toolUseId, (receipt) => {
          receipt.message = canonicalMessage;
        });
      }
      const result = await runner.runAt005Phases(
        { ...fixture.options, evidenceRoot: root },
        fixture.deps,
      );
      expect(result.ok).toBe(true);
      expect(result.failures).toEqual([]);
    } finally {
      removeTestTree(root);
    }
  });

  it("accepts a consistent receipt interval strictly inside the host process interval", async () => {
    const root = mkdtempSync(join(tmpdir(), "ut-e4-receipt-host-interval-"));
    try {
      const fixture = makeAt005Fixture();
      const physical = installReceiptWritingHost(fixture, root, { kind: "none" });
      let intervalPreconditionVerified = false;
      mutateWarm1Receipt(fixture, physical, "warm1-tool-1", (row, host) => {
        row.startedAt = host.process.startedAt + 110;
        row.endedAt = Number(row.startedAt) + 10;
        row.elapsedMs = Number(row.endedAt) - Number(row.startedAt);
        expect(Number(row.startedAt)).toBeGreaterThan(host.process.startedAt);
        expect(Number(row.endedAt)).toBeLessThan(host.process.endedAt);
        expect(row.startedAt).not.toBe(host.hookEvents[0].startedAt);
        expect(row.endedAt).not.toBe(host.hookEvents[0].endedAt);
        expect(row.elapsedMs).toBe(Number(row.endedAt) - Number(row.startedAt));
        intervalPreconditionVerified = true;
      });

      const result = await runner.runAt005Phases(
        { ...fixture.options, evidenceRoot: root },
        fixture.deps,
      );
      expect(intervalPreconditionVerified).toBe(true);
      expect(result.ok).toBe(true);
      expect(result.failures).toEqual([]);
    } finally {
      removeTestTree(root);
    }
  });

  async function expectTimingRejection(
    field: "startedAt" | "endedAt" | "elapsedMs",
    mutate: Parameters<typeof mutateWarm1Receipt>[3],
  ) {
    const root = mkdtempSync(join(tmpdir(), "ut-e4-receipt-timing-"));
    try {
      const fixture = makeAt005Fixture();
      const physical = installReceiptWritingHost(fixture, root, { kind: "none" });
      mutateWarm1Receipt(fixture, physical, "warm1-tool-1", mutate);
      const result = await runner.runAt005Phases(
        { ...fixture.options, evidenceRoot: root },
        fixture.deps,
      );
      expect(result.ok).toBe(false);
      expect(result.failures).toEqual([`guard_receipt_invalid:warm1:warm1-tool-1:${field}`]);
    } finally {
      removeTestTree(root);
    }
  }

  it("classifies receipt start before the host process as invalid", async () => {
    await expectTimingRejection("startedAt", (row, host) => {
      row.startedAt = host.process.startedAt - 1;
      row.elapsedMs = Number(row.endedAt) - Number(row.startedAt);
    });
  });

  it("classifies receipt end after the host process as invalid", async () => {
    await expectTimingRejection("endedAt", (row, host) => {
      row.endedAt = host.process.endedAt + 1;
      row.elapsedMs = Number(row.endedAt) - Number(row.startedAt);
    });
  });

  it("classifies an inconsistent receipt duration as invalid", async () => {
    await expectTimingRejection("elapsedMs", (row) => {
      row.elapsedMs = Number(row.elapsedMs) + 1;
    });
  });

  it.each([
    ["work-guard", "warm1-tool-2", "BLOCK: not an allowed generic type"],
    ["agent-guard", "warm1-tool-4", "BLOCK: uncommitted file"],
    ["work-guard", "warm1-tool-2", "BLOCK"],
    ["agent-guard", "warm1-tool-4", "BLOCK"],
  ])("rejects a wrong canonical %s deny reason", async (_guard, toolUseId, message) => {
    const root = mkdtempSync(join(tmpdir(), "ut-e4-receipt-wrong-deny-reason-"));
    try {
      const fixture = makeAt005Fixture();
      for (const [id, rawMessage] of RAW_DENIALS)
        setRawDeny(fixture.hostResults[2], id, rawMessage);
      const physical = installReceiptWritingHost(fixture, root, { kind: "none" });
      mutateWarm1Receipt(fixture, physical, toolUseId, (row) => {
        row.message = message;
      });

      const result = await runner.runAt005Phases(
        { ...fixture.options, evidenceRoot: root },
        fixture.deps,
      );
      expect(result.ok).toBe(false);
      expect(result.failures).toEqual([`guard_result_mismatch:warm1:${toolUseId}:message`]);
    } finally {
      removeTestTree(root);
    }
  });
});
