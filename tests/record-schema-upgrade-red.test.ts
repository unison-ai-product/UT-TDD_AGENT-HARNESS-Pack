import { describe, expect, it, vi } from "vitest";
import {
  type Backup,
  deepFreeze,
  type Inventory,
  makeRegistry,
  requireRecordSchemaModule,
  type SchemaRegistry,
} from "./support/record-schema-compat-fixture.ts";

type InstalledRecord = Inventory["records"][number];

function withReviewVersions(
  registry: SchemaRegistry,
  readableVersions: number[],
  writableVersion: number,
): SchemaRegistry {
  return {
    ...registry,
    families: registry.families.map((family) =>
      family.schema_id === "review-verdict"
        ? {
            ...family,
            readable_versions: readableVersions,
            writable_version: writableVersion,
          }
        : family,
    ),
  };
}

function inventory(records: InstalledRecord[], allRecordPaths = records.map(({ path }) => path)) {
  return { records, allRecordPaths };
}

function record(path: string, schemaRevision: number | null, schemaId = "review-verdict") {
  return { path, schema_id: schemaId, schema_revision: schemaRevision };
}

function backup(
  overrides: Partial<Backup> & Pick<Backup, "record_path" | "schema_id" | "schema_revision">,
): Backup {
  return {
    record_path: overrides.record_path,
    schema_id: overrides.schema_id,
    schema_revision: overrides.schema_revision,
    backup_path: overrides.backup_path ?? `backup/${overrides.record_path}.json`,
    intact: overrides.intact ?? true,
  };
}

const allowUpgrade = { allowStart: true, findings: [] };
const allowRollback = {
  allow: true,
  readable: ["p1"],
  restorable: [],
  blocked: [],
  unrollbackable: [],
  findings: [],
};

describe("record schema upgrade and rollback decisions", () => {
  describe("U-RECSCHEMA-014", () => {
    it.fails("one unreadable installed record prevents upgrade", async () => {
      const { startUpgrade } = await requireRecordSchemaModule();
      const gate = { proceed: vi.fn() };
      const next = withReviewVersions(makeRegistry(), [2, 3], 3);

      const result = startUpgrade(
        { next, installed: inventory([record("p1", 1), record("p2", 2)]) },
        gate,
      );

      expect(result).toEqual({
        allowStart: false,
        findings: [
          {
            rule: "upgrade-record-unreadable",
            subject: "p1",
            reason: "version-not-readable",
            found: 1,
            readable: [2, 3],
          },
        ],
      });
      expect(gate.proceed).not.toHaveBeenCalled();
    });
  });

  describe("U-RECSCHEMA-015", () => {
    it.fails("upgrade scans every record and proceeds exactly once", async () => {
      const { startUpgrade } = await requireRecordSchemaModule();
      const next = withReviewVersions(makeRegistry(), [2, 3], 3);

      const allowedGate = { proceed: vi.fn() };
      const allowed = startUpgrade(
        { next, installed: inventory([record("p2", 3), record("p1", 2)]) },
        allowedGate,
      );
      expect(allowed).toEqual(allowUpgrade);
      expect(allowedGate.proceed).toHaveBeenCalledTimes(1);
      expect(allowedGate.proceed).toHaveBeenCalledWith(allowed);

      const manyGate = { proceed: vi.fn() };
      const manyRecords = Array.from({ length: 100 }, (_, index) =>
        record(`p${String(index).padStart(3, "0")}`, index === 99 ? 1 : 2),
      );
      const many = startUpgrade({ next, installed: inventory(manyRecords) }, manyGate);
      expect(many).toEqual({
        allowStart: false,
        findings: [
          {
            rule: "upgrade-record-unreadable",
            subject: "p099",
            reason: "version-not-readable",
            found: 1,
            readable: [2, 3],
          },
        ],
      });
      expect(manyGate.proceed).not.toHaveBeenCalled();

      const outOfOrderGate = { proceed: vi.fn() };
      const outOfOrder = startUpgrade(
        {
          next,
          installed: inventory([record("p9", 1), record("p3", 1), record("p5", 1)]),
        },
        outOfOrderGate,
      );
      expect(outOfOrder).toEqual({
        allowStart: false,
        findings: [
          {
            rule: "upgrade-record-unreadable",
            subject: "p3",
            reason: "version-not-readable",
            found: 1,
            readable: [2, 3],
          },
          {
            rule: "upgrade-record-unreadable",
            subject: "p5",
            reason: "version-not-readable",
            found: 1,
            readable: [2, 3],
          },
          {
            rule: "upgrade-record-unreadable",
            subject: "p9",
            reason: "version-not-readable",
            found: 1,
            readable: [2, 3],
          },
        ],
      });
      expect(outOfOrderGate.proceed).not.toHaveBeenCalled();

      const emptyGate = { proceed: vi.fn() };
      const empty = startUpgrade({ next, installed: inventory([]) }, emptyGate);
      expect(empty).toEqual(allowUpgrade);
      expect(emptyGate.proceed).toHaveBeenCalledTimes(1);
      expect(emptyGate.proceed).toHaveBeenCalledWith(empty);
    });
  });

  describe("U-RECSCHEMA-016", () => {
    it.fails("upgrade requires complete readable inventory", async () => {
      const { startUpgrade } = await requireRecordSchemaModule();
      const next = withReviewVersions(makeRegistry(), [2, 3], 3);

      const missingGate = { proceed: vi.fn() };
      const missing = startUpgrade(
        { next, installed: inventory([record("p1", 2)], ["p1", "p7"]) },
        missingGate,
      );
      expect(missing).toEqual({
        allowStart: false,
        findings: [{ rule: "upgrade-inventory-incomplete", subject: "p7" }],
      });
      expect(missingGate.proceed).not.toHaveBeenCalled();

      const envelopeGate = { proceed: vi.fn() };
      const envelope = startUpgrade(
        { next, installed: inventory([record("pn", null)]) },
        envelopeGate,
      );
      expect(envelope).toEqual({
        allowStart: false,
        findings: [
          { rule: "upgrade-record-unreadable", subject: "pn", reason: "envelope-missing" },
        ],
      });
      expect(envelopeGate.proceed).not.toHaveBeenCalled();

      const removedGate = { proceed: vi.fn() };
      const removedRegistry: SchemaRegistry = {
        ...makeRegistry(),
        families: makeRegistry().families.filter((family) => family.schema_id !== "review-verdict"),
      };
      const removed = startUpgrade(
        { next: removedRegistry, installed: inventory([record("pr", 1)]) },
        removedGate,
      );
      expect(removed).toEqual({
        allowStart: false,
        findings: [{ rule: "upgrade-record-unreadable", subject: "pr", reason: "family-removed" }],
      });
      expect(removedGate.proceed).not.toHaveBeenCalled();

      const allowedGate = { proceed: vi.fn() };
      const allowed = startUpgrade(
        { next, installed: inventory([record("p2", 2), record("p3", 3)]) },
        allowedGate,
      );
      expect(allowed).toEqual(allowUpgrade);
      expect(allowedGate.proceed).toHaveBeenCalledTimes(1);
      expect(allowedGate.proceed).toHaveBeenCalledWith(allowed);
    });
  });

  describe("U-RECSCHEMA-017", () => {
    it.fails("upgrade and rollback decisions are deterministic and precede proceed", async () => {
      const { startRollback, startUpgrade } = await requireRecordSchemaModule();
      const next = withReviewVersions(makeRegistry(), [2, 3], 3);
      const upgradeInput: Parameters<typeof startUpgrade>[0] = {
        next,
        installed: inventory([record("p3", 1), record("p1", 2), record("p2", 1)]),
      };
      const firstUpgrade = startUpgrade(upgradeInput, { proceed: vi.fn() });
      const repeatUpgrade = startUpgrade(upgradeInput, { proceed: vi.fn() });
      expect(firstUpgrade).toEqual(repeatUpgrade);
      const reversedUpgrade = startUpgrade(
        {
          next,
          installed: inventory(
            [...upgradeInput.installed.records].reverse(),
            [...upgradeInput.installed.allRecordPaths].reverse(),
          ),
        },
        { proceed: vi.fn() },
      );
      expect(firstUpgrade).toEqual(reversedUpgrade);

      const frozenUpgrade = deepFreeze({
        next: withReviewVersions(makeRegistry(), [2, 3], 3),
        installed: inventory([record("p1", 2)]),
      });
      expect(() => startUpgrade(frozenUpgrade, { proceed: vi.fn() })).not.toThrow();

      const upgradeInventory = inventory([record("p1", 2)]);
      const upgradeGate = {
        proceed: vi.fn(() => {
          upgradeInventory.records.push(record("p2", 1));
        }),
      };
      const upgradeDecision = startUpgrade({ next, installed: upgradeInventory }, upgradeGate);
      expect(upgradeDecision).toEqual(allowUpgrade);
      expect(upgradeGate.proceed).toHaveBeenCalledTimes(1);
      expect(upgradeGate.proceed).toHaveBeenCalledWith(upgradeDecision);
      expect(upgradeInventory.records).toHaveLength(2);

      const target = makeRegistry();
      const rollbackInput = {
        target,
        installed: inventory([record("p3", 3), record("p1", 1)]),
        backups: [backup({ record_path: "p3", schema_id: "review-verdict", schema_revision: 2 })],
      };
      const firstRollback = startRollback(rollbackInput, { proceed: vi.fn() });
      const repeatRollback = startRollback(rollbackInput, { proceed: vi.fn() });
      expect(firstRollback).toEqual(repeatRollback);
      const reversedRollback = startRollback(
        {
          ...rollbackInput,
          installed: inventory(
            [...rollbackInput.installed.records].reverse(),
            [...rollbackInput.installed.allRecordPaths].reverse(),
          ),
        },
        { proceed: vi.fn() },
      );
      expect(firstRollback).toEqual(reversedRollback);

      const frozenRollback = deepFreeze({
        target: makeRegistry(),
        installed: inventory([record("p1", 1)]),
        backups: [] as Backup[],
      });
      expect(() => startRollback(frozenRollback, { proceed: vi.fn() })).not.toThrow();

      const rollbackInventory = inventory([record("p1", 1)]);
      const rollbackGate = {
        proceed: vi.fn(() => {
          rollbackInventory.records.push(record("p3", 3));
        }),
      };
      const rollbackDecision = startRollback(
        { target, installed: rollbackInventory, backups: [] },
        rollbackGate,
      );
      expect(rollbackDecision).toEqual(allowRollback);
      expect(rollbackGate.proceed).toHaveBeenCalledTimes(1);
      expect(rollbackGate.proceed).toHaveBeenCalledWith(rollbackDecision);
      expect(rollbackInventory.records).toHaveLength(2);
    });
  });
});
