import { describe, expect, it, vi } from "vitest";
import { requireRecordSchemaModule } from "./support/record-schema-compat-fixture.ts";
import {
  CONSUMER,
  dir,
  emptyRegistry,
  envelope,
  file,
  memoryFs,
  ROOT,
  registryN,
  requireRecordInventoryModule,
  snapshotText,
  symlink,
} from "./support/record-schema-update-gate-fixture.ts";

// L7: dev/docs/test-design/harness/L7-unit/L7-record-schema-update-gate-test-design.md (#481)。
// 純粋・注入の fs の oracle (001〜005、011〜013)。未実装のため it。

const RUNTIME = `${CONSUMER}/.ut-tdd/runtime`;
const E0 = { ".ut-tdd/evidence/legacy.json": file(JSON.stringify({ legacy: true })) };
const p = (name: string) => `${ROOT}/${name}`;

describe("record schema update gate Red candidates (pure)", () => {
  it("U-RSUPG-001: inventory counts every entry under the declared roots only", async () => {
    const { collectRecordInventory } = await requireRecordInventoryModule();
    const fs = memoryFs({
      ...E0,
      [p("v2.json")]: file(envelope(2)),
      [p("v1.json")]: file(envelope(1)),
    });
    const inventory = collectRecordInventory({ consumerRoot: CONSUMER, roots: [ROOT] }, fs);
    expect(inventory).toEqual({
      allRecordPaths: [p("v1.json"), p("v2.json")],
      records: [
        { path: p("v1.json"), schema_id: "review-verdict", schema_revision: 1 },
        { path: p("v2.json"), schema_id: "review-verdict", schema_revision: 2 },
      ],
    });
  });

  it.each([
    ["notes.txt", file("note")],
    ["x.json", file(JSON.stringify({ schema_revision: 2 }))],
    ["y.json", file("{not json")],
    ["z.json", symlink()],
  ] as const)("U-RSUPG-002: unreadable entry %s stays in allRecordPaths and blocks", async (name, node) => {
    const { collectRecordInventory } = await requireRecordInventoryModule();
    const { startUpgrade } = await requireRecordSchemaModule();
    const fs = memoryFs({ ...E0, [p("v2.json")]: file(envelope(2)), [p(name)]: node });
    const inventory = collectRecordInventory({ consumerRoot: CONSUMER, roots: [ROOT] }, fs);
    expect(inventory.allRecordPaths).toContain(p(name));
    expect(inventory.records.map((record) => record.path)).not.toContain(p(name));
    const gate = { proceed: vi.fn() };
    const decision = startUpgrade({ next: registryN(), installed: inventory }, gate);
    expect(decision.allowStart).toBe(false);
    expect(decision.findings).toEqual([{ rule: "upgrade-inventory-incomplete", subject: p(name) }]);
    expect(gate.proceed).not.toHaveBeenCalled();
  });

  it.each([
    ["string", JSON.stringify({ schema_id: "review-verdict", schema_revision: "2" })],
    ["zero", JSON.stringify({ schema_id: "review-verdict", schema_revision: 0 })],
    ["absent", JSON.stringify({ schema_id: "review-verdict" })],
  ] as const)("U-RSUPG-003: invalid schema_revision (%s) is recorded as null", async (_label, text) => {
    const { collectRecordInventory } = await requireRecordInventoryModule();
    const { startUpgrade } = await requireRecordSchemaModule();
    const fs = memoryFs({ ...E0, [p("r.json")]: file(text) });
    const inventory = collectRecordInventory({ consumerRoot: CONSUMER, roots: [ROOT] }, fs);
    expect(inventory.records).toEqual([
      { path: p("r.json"), schema_id: "review-verdict", schema_revision: null },
    ]);
    const decision = startUpgrade(
      { next: registryN(), installed: inventory },
      { proceed: vi.fn() },
    );
    expect(decision.allowStart).toBe(false);
    expect(decision.findings).toEqual([
      expect.objectContaining({
        rule: "upgrade-record-unreadable",
        reason: "envelope-missing",
        subject: p("r.json"),
      }),
    ]);
  });

  it("U-RSUPG-004: an absent snapshot is an empty declaration", async () => {
    const { readRecordSchemaSnapshot, checkRecordSchemaBeforeSwitch } =
      await requireRecordInventoryModule();
    const fs = memoryFs({ ...E0, [p("v2.json")]: file(envelope(2)) });
    const read = readRecordSchemaSnapshot({ runtimeRoot: RUNTIME, generationId: "gen-a" }, fs);
    expect(read).toEqual({ kind: "absent" });
    const gate = { proceed: vi.fn() };
    const decision = checkRecordSchemaBeforeSwitch(
      {
        executingRegistry: registryN(),
        executingRoots: [ROOT],
        activeSnapshot: read,
        consumerRoot: CONSUMER,
      },
      { fs, gate },
    );
    expect(decision).toEqual({ allowStart: true, findings: [] });
    expect(gate.proceed).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["unparsable", "{"],
    ["schema", snapshotText({ generation_id: "gen-a", schema: "other" as never })],
    [
      "registry",
      snapshotText({
        generation_id: "gen-a",
        registry: {
          registry_revision: 1,
          families: [
            {
              schema_id: "review-verdict",
              readable_versions: [],
              writable_version: 1,
              migration_ref: null,
            },
          ],
        } as never,
      }),
    ],
    ["generation", snapshotText({ generation_id: "gen-other" })],
    ["root", snapshotText({ generation_id: "gen-a", record_roots: ["../x"] })],
  ] as const)("U-RSUPG-005: a broken snapshot (%s) fails closed", async (_label, text) => {
    const { readRecordSchemaSnapshot, checkRecordSchemaBeforeSwitch } =
      await requireRecordInventoryModule();
    const fs = memoryFs({ ".ut-tdd/runtime/record-schema/gen-a.json": file(text) });
    const read = readRecordSchemaSnapshot({ runtimeRoot: RUNTIME, generationId: "gen-a" }, fs);
    expect(read.kind).toBe("invalid");
    const gate = { proceed: vi.fn() };
    const decision = checkRecordSchemaBeforeSwitch(
      {
        executingRegistry: registryN(),
        executingRoots: [ROOT],
        activeSnapshot: read,
        consumerRoot: CONSUMER,
      },
      { fs, gate },
    );
    expect(decision.allowStart).toBe(false);
    expect(decision.findings.map((finding) => finding.rule)).toEqual([
      "record-schema-snapshot-invalid",
    ]);
    expect(gate.proceed).not.toHaveBeenCalled();
  });

  it("U-RSUPG-011: rollback to a generation without snapshot counts the current roots", async () => {
    const { buildRollbackGateInput, collectRecordInventory, readRecordSchemaSnapshot } =
      await requireRecordInventoryModule();
    const { startRollback } = await requireRecordSchemaModule();
    const fs = memoryFs({
      ...E0,
      [p("v2.json")]: file(envelope(2)),
      [p("v3.json")]: file(envelope(3)),
      ".ut-tdd/runtime/record-schema/gen-b.json": file(snapshotText({})),
    });
    const current = readRecordSchemaSnapshot({ runtimeRoot: RUNTIME, generationId: "gen-b" }, fs);
    const built = buildRollbackGateInput({
      targetSnapshot: { kind: "absent" },
      currentSnapshot: current,
      executingRoots: [],
      inventoryOf: (roots) => collectRecordInventory({ consumerRoot: CONSUMER, roots }, fs),
      backups: [],
    });
    if (!("target" in built)) throw new Error("expected a rollback input");
    expect(built.target).toEqual(emptyRegistry());
    expect(built.installed.allRecordPaths).toEqual([p("v2.json"), p("v3.json")]);
    const gate = { proceed: vi.fn() };
    const result = startRollback(
      { target: built.target, installed: built.installed, backups: [] },
      gate,
    );
    expect(result.allow).toBe(false);
    expect(result.blocked.map((entry) => entry.reason)).toEqual([
      "family-absent-in-target",
      "family-absent-in-target",
    ]);
    expect(result.unrollbackable).toEqual([{ schema_id: "review-verdict", revisions: [2, 3] }]);
    expect(gate.proceed).not.toHaveBeenCalled();
  });

  it("U-RSUPG-012: a broken rollback target is not treated as empty", async () => {
    const { buildRollbackGateInput, readRecordSchemaSnapshot } =
      await requireRecordInventoryModule();
    const fs = memoryFs({
      ".ut-tdd/runtime/record-schema/gen-a.json": file(
        snapshotText({
          generation_id: "gen-a",
          registry: {
            registry_revision: 1,
            families: [
              {
                schema_id: "review-verdict",
                readable_versions: [],
                writable_version: 1,
                migration_ref: null,
              },
            ],
          } as never,
        }),
      ),
    });
    const target = readRecordSchemaSnapshot({ runtimeRoot: RUNTIME, generationId: "gen-a" }, fs);
    const built = buildRollbackGateInput({
      targetSnapshot: target,
      currentSnapshot: { kind: "absent" },
      executingRoots: [ROOT],
      inventoryOf: () => ({ records: [], allRecordPaths: [] }),
      backups: [],
    });
    expect(built).toEqual({
      findings: [expect.objectContaining({ rule: "record-schema-snapshot-invalid" })],
    });
  });

  it("U-RSUPG-013: plain directories are traversal-only, directory symlinks are not followed", async () => {
    const { collectRecordInventory } = await requireRecordInventoryModule();
    const { startUpgrade } = await requireRecordSchemaModule();
    const nested = memoryFs({
      ...E0,
      [p("sub/v2.json")]: file(envelope(2)),
      [p("empty")]: dir(),
      [p("v2.json")]: file(envelope(2)),
    });
    const inventory = collectRecordInventory({ consumerRoot: CONSUMER, roots: [ROOT] }, nested);
    expect(inventory.allRecordPaths).toEqual([p("sub/v2.json"), p("v2.json")]);
    expect(inventory.records.map((record) => record.path)).toEqual([
      p("sub/v2.json"),
      p("v2.json"),
    ]);
    expect(startUpgrade({ next: registryN(), installed: inventory }, { proceed: vi.fn() })).toEqual(
      {
        allowStart: true,
        findings: [],
      },
    );

    const linked = memoryFs({ ...E0, [p("sub")]: symlink(), [p("v2.json")]: file(envelope(2)) });
    const linkedInventory = collectRecordInventory(
      { consumerRoot: CONSUMER, roots: [ROOT] },
      linked,
    );
    expect(linkedInventory.allRecordPaths).toContain(p("sub"));
    const decision = startUpgrade(
      { next: registryN(), installed: linkedInventory },
      { proceed: vi.fn() },
    );
    expect(decision.findings).toEqual([
      { rule: "upgrade-inventory-incomplete", subject: p("sub") },
    ]);
  });
});
