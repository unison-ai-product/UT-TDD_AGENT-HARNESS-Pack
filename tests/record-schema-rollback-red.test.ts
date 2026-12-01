import { describe, expect, it, vi } from "vitest";
import {
  type Backup,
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

const allowRollback = {
  allow: true,
  readable: [],
  restorable: [],
  blocked: [],
  unrollbackable: [],
  findings: [],
};

describe("record schema upgrade and rollback decisions", () => {
  describe("U-RECSCHEMA-018", () => {
    it.fails("a newer unreadable record blocks all rollback", async () => {
      const { startRollback } = await requireRecordSchemaModule();
      const gate = { proceed: vi.fn() };

      const result = startRollback(
        {
          target: makeRegistry(),
          installed: inventory([record("p1", 1), record("p3", 3)]),
          backups: [],
        },
        gate,
      );

      expect(result).toEqual({
        allow: false,
        readable: ["p1"],
        restorable: [],
        blocked: [
          { path: "p3", schema_id: "review-verdict", found: 3, reason: "newer-writable-record" },
        ],
        unrollbackable: [{ schema_id: "review-verdict", revisions: [3] }],
        findings: [
          expect.objectContaining({ rule: "rollback-unreadable-records-remain", subject: "p3" }),
        ],
      });
      expect(gate.proceed).not.toHaveBeenCalled();
    });
  });

  describe("U-RECSCHEMA-019", () => {
    it.fails("readable rollback scope is allowed and sorted", async () => {
      const { startRollback } = await requireRecordSchemaModule();
      const gate = { proceed: vi.fn() };

      const result = startRollback(
        {
          target: makeRegistry(),
          installed: inventory([record("p2", 2), record("p1", 1)]),
          backups: [],
        },
        gate,
      );

      expect(result).toEqual({
        allow: true,
        readable: ["p1", "p2"],
        restorable: [],
        blocked: [],
        unrollbackable: [],
        findings: [],
      });
      expect(gate.proceed).toHaveBeenCalledTimes(1);
      expect(gate.proceed).toHaveBeenCalledWith(result);

      const emptyGate = { proceed: vi.fn() };
      const empty = startRollback(
        { target: makeRegistry(), installed: inventory([]), backups: [] },
        emptyGate,
      );
      expect(empty).toEqual(allowRollback);
      expect(emptyGate.proceed).toHaveBeenCalledTimes(1);
      expect(emptyGate.proceed).toHaveBeenCalledWith(empty);
    });
  });

  describe("U-RECSCHEMA-020", () => {
    it.fails("rollback trusts only matching intact readable backups", async () => {
      const { startRollback } = await requireRecordSchemaModule();
      const target = makeRegistry();
      const expectedBlocked = (reason: string) => ({
        allow: false,
        readable: [],
        restorable: [],
        blocked: [{ path: "p3", schema_id: "review-verdict", found: 3, reason }],
        unrollbackable: [{ schema_id: "review-verdict", revisions: [3] }],
        findings: [
          expect.objectContaining({ rule: "rollback-unreadable-records-remain", subject: "p3" }),
        ],
      });

      const validGate = { proceed: vi.fn() };
      const valid = startRollback(
        {
          target,
          installed: inventory([record("p3", 3)]),
          backups: [backup({ record_path: "p3", schema_id: "review-verdict", schema_revision: 2 })],
        },
        validGate,
      );
      expect(valid).toEqual({
        allow: true,
        readable: [],
        restorable: ["p3"],
        blocked: [],
        unrollbackable: [],
        findings: [],
      });
      expect(validGate.proceed).toHaveBeenCalledTimes(1);
      expect(validGate.proceed).toHaveBeenCalledWith(valid);

      const invalidCases: Array<{ backup: Backup; reason: string }> = [
        {
          backup: backup({
            record_path: "p3",
            schema_id: "review-verdict",
            schema_revision: 2,
            intact: false,
          }),
          reason: "backup-not-intact",
        },
        {
          backup: backup({ record_path: "p3", schema_id: "review-verdict", schema_revision: 3 }),
          reason: "backup-version-unreadable",
        },
        {
          backup: backup({ record_path: "p4", schema_id: "review-verdict", schema_revision: 2 }),
          reason: "newer-writable-record",
        },
        {
          backup: backup({ record_path: "p3", schema_id: "receipt", schema_revision: 1 }),
          reason: "newer-writable-record",
        },
      ];
      for (const { backup: invalidBackup, reason } of invalidCases) {
        const gate = { proceed: vi.fn() };
        const result = startRollback(
          { target, installed: inventory([record("p3", 3)]), backups: [invalidBackup] },
          gate,
        );
        expect(result).toEqual(expectedBlocked(reason));
        expect(gate.proceed).not.toHaveBeenCalled();
      }
    });
  });

  describe("U-RECSCHEMA-021", () => {
    it.fails("rollback is all-or-nothing but reports recoverable scope", async () => {
      const { startRollback } = await requireRecordSchemaModule();
      const gate = { proceed: vi.fn() };

      const result = startRollback(
        {
          target: makeRegistry(),
          installed: inventory([record("p3", 3), record("p1", 1), record("p2", 3)]),
          backups: [backup({ record_path: "p2", schema_id: "review-verdict", schema_revision: 2 })],
        },
        gate,
      );

      expect(result).toEqual({
        allow: false,
        readable: ["p1"],
        restorable: ["p2"],
        blocked: [
          { path: "p3", schema_id: "review-verdict", found: 3, reason: "newer-writable-record" },
        ],
        unrollbackable: [{ schema_id: "review-verdict", revisions: [3] }],
        findings: [
          expect.objectContaining({ rule: "rollback-unreadable-records-remain", subject: "p3" }),
        ],
      });
      expect(gate.proceed).not.toHaveBeenCalled();
    });
  });

  describe("U-RECSCHEMA-022", () => {
    it.fails("rollback classifies missing families, inventory and versions", async () => {
      const { startRollback } = await requireRecordSchemaModule();
      const target = makeRegistry();

      const removedGate = { proceed: vi.fn() };
      const removed = startRollback(
        {
          target,
          installed: inventory([record("pn", 2, "new-fam")]),
          backups: [backup({ record_path: "pn", schema_id: "new-fam", schema_revision: 1 })],
        },
        removedGate,
      );
      expect(removed).toEqual({
        allow: false,
        readable: [],
        restorable: [],
        blocked: [
          { path: "pn", schema_id: "new-fam", found: 2, reason: "family-absent-in-target" },
        ],
        unrollbackable: [{ schema_id: "new-fam", revisions: [2] }],
        findings: [
          expect.objectContaining({ rule: "rollback-unreadable-records-remain", subject: "pn" }),
        ],
      });
      expect(removedGate.proceed).not.toHaveBeenCalled();

      const inventoryGate = { proceed: vi.fn() };
      const incomplete = startRollback(
        { target, installed: inventory([], ["p8"]), backups: [] },
        inventoryGate,
      );
      expect(incomplete).toEqual({
        allow: false,
        readable: [],
        restorable: [],
        blocked: [],
        unrollbackable: [],
        findings: [{ rule: "rollback-inventory-incomplete", subject: "p8" }],
      });
      expect(inventoryGate.proceed).not.toHaveBeenCalled();

      const classificationGate = { proceed: vi.fn() };
      const classificationTarget = withReviewVersions(target, [2], 2);
      const classified = startRollback(
        {
          target: classificationTarget,
          installed: inventory([record("p3", 3), record("p1", 1)]),
          backups: [],
        },
        classificationGate,
      );
      expect(classified).toEqual({
        allow: false,
        readable: [],
        restorable: [],
        blocked: [
          { path: "p1", schema_id: "review-verdict", found: 1, reason: "backup-missing" },
          { path: "p3", schema_id: "review-verdict", found: 3, reason: "newer-writable-record" },
        ],
        unrollbackable: [{ schema_id: "review-verdict", revisions: [1, 3] }],
        findings: [
          expect.objectContaining({ rule: "rollback-unreadable-records-remain", subject: "p1" }),
          expect.objectContaining({ rule: "rollback-unreadable-records-remain", subject: "p3" }),
        ],
      });
      expect(classificationGate.proceed).not.toHaveBeenCalled();

      const unknownGate = { proceed: vi.fn() };
      const unknown = startRollback(
        { target, installed: inventory([record("pn", null)]), backups: [] },
        unknownGate,
      );
      expect(unknown).toEqual({
        allow: false,
        readable: [],
        restorable: [],
        blocked: [
          { path: "pn", schema_id: "review-verdict", found: null, reason: "envelope-missing" },
        ],
        unrollbackable: [{ schema_id: "review-verdict", revisions: [null] }],
        findings: [
          expect.objectContaining({ rule: "rollback-unreadable-records-remain", subject: "pn" }),
        ],
      });
      expect(unknownGate.proceed).not.toHaveBeenCalled();

      const recoveredGate = { proceed: vi.fn() };
      const recovered = startRollback(
        {
          target,
          installed: inventory([record("pn", null)]),
          backups: [backup({ record_path: "pn", schema_id: "review-verdict", schema_revision: 2 })],
        },
        recoveredGate,
      );
      expect(recovered).toEqual({
        allow: true,
        readable: [],
        restorable: ["pn"],
        blocked: [],
        unrollbackable: [],
        findings: [],
      });
      expect(recoveredGate.proceed).toHaveBeenCalledTimes(1);
      expect(recoveredGate.proceed).toHaveBeenCalledWith(recovered);
    });
  });
});
