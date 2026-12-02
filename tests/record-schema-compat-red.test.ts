import { describe, expect, it } from "vitest";
import {
  deepFreeze,
  makeRecord,
  makeRegistry,
  requireRecordSchemaModule,
  type SchemaFamily,
  type SchemaRegistry,
} from "./support/record-schema-compat-fixture.ts";

const subject = "docs/record.json";

function registryWithFamily(registry: SchemaRegistry, schemaId: string): SchemaFamily {
  const family = registry.families.find((candidate) => candidate.schema_id === schemaId);
  if (!family) throw new Error(`Missing fixture family: ${schemaId}`);
  return family;
}

function cloneRegistry(registry: SchemaRegistry): SchemaRegistry {
  return structuredClone(registry);
}

describe("Issue #2098 Red: record schema compatibility, candidates 001–005", () => {
  describe("U-RECSCHEMA-001", () => {
    it.fails("accepts every readable revision without transforming the record", async () => {
      const { readRecord } = await requireRecordSchemaModule();
      const registry = makeRegistry();
      for (const revision of [1, 2]) {
        const raw = deepFreeze(makeRecord(revision));
        const before = structuredClone(raw);
        const result = readRecord({ registry, expectedSchemaId: "review-verdict", raw, subject });

        expect(result).toEqual({ ok: true, revision, record: raw });
        expect(result.ok).toBe(true);
        if (result.ok) expect(result.record).toBe(raw);
        expect(raw).toEqual(before);
        expect(raw).toHaveProperty("extra", { z: 1 });
      }
    });
  });

  describe("U-RECSCHEMA-002", () => {
    it.fails("returns only a typed finding for unreadable old and new revisions", async () => {
      const { readRecord } = await requireRecordSchemaModule();
      const registry = makeRegistry();
      const oldOnly = cloneRegistry(registry);
      const family = registryWithFamily(oldOnly, "review-verdict");
      family.readable_versions = [2, 3];
      family.writable_version = 3;

      for (const [testRegistry, raw, found, readable] of [
        [registry, makeRecord(3), 3, [1, 2]],
        [oldOnly, makeRecord(1), 1, [2, 3]],
      ] as const) {
        const result = readRecord({
          registry: testRegistry,
          expectedSchemaId: "review-verdict",
          raw,
          subject,
        });
        expect(result).toEqual({
          ok: false,
          finding: {
            rule: "record-schema-unreadable-version",
            subject,
            found,
            readable,
          },
        });
        expect(Object.keys(result).sort()).toEqual(["finding", "ok"]);
        expect(result).not.toHaveProperty("record");
      }
    });
  });

  describe("U-RECSCHEMA-003", () => {
    it.fails("distinguishes missing envelope, invalid revision, ID mismatch, and unknown family", async () => {
      const { readRecord } = await requireRecordSchemaModule();
      const registry = makeRegistry();
      const missingSchemaId = { schema_revision: 2, verdict: "PASS" };
      const missingRevision = { schema_id: "review-verdict", verdict: "PASS" };
      const cases: Array<{ raw: unknown; expectedSchemaId: string; rule: string }> = [
        { raw: null, expectedSchemaId: "review-verdict", rule: "record-schema-missing" },
        { raw: [], expectedSchemaId: "review-verdict", rule: "record-schema-missing" },
        { raw: "record", expectedSchemaId: "review-verdict", rule: "record-schema-missing" },
        { raw: missingSchemaId, expectedSchemaId: "review-verdict", rule: "record-schema-missing" },
        { raw: missingRevision, expectedSchemaId: "review-verdict", rule: "record-schema-missing" },
        ...["2", 2.5, 0, -1, Number.NaN, Number.POSITIVE_INFINITY].map((revision) => ({
          raw: { schema_id: "review-verdict", schema_revision: revision, verdict: "PASS" },
          expectedSchemaId: "review-verdict",
          rule: "record-schema-revision-invalid",
        })),
        {
          raw: { schema_id: "receipt", schema_revision: 1, verdict: "PASS" },
          expectedSchemaId: "review-verdict",
          rule: "record-schema-id-mismatch",
        },
        {
          raw: makeRecord(99),
          expectedSchemaId: "no-such",
          rule: "record-schema-unknown-family",
        },
      ];

      for (const { raw, expectedSchemaId, rule } of cases) {
        const result = readRecord({ registry, expectedSchemaId, raw, subject });
        expect(result).toMatchObject({ ok: false, finding: { rule } });
        expect(result).not.toHaveProperty("record");
      }
    });
  });

  describe("U-RECSCHEMA-004", () => {
    it.fails("reports only the primary read violation and fails closed on an invalid registry", async () => {
      const { readRecord } = await requireRecordSchemaModule();
      const registry = makeRegistry();
      const mismatch = readRecord({
        registry,
        expectedSchemaId: "review-verdict",
        raw: { schema_id: "receipt", schema_revision: 99 },
        subject,
      });
      expect(mismatch).toMatchObject({
        ok: false,
        finding: { rule: "record-schema-id-mismatch", subject },
      });

      const unknown = readRecord({
        registry,
        expectedSchemaId: "no-such",
        raw: makeRecord(99),
        subject,
      });
      expect(unknown).toMatchObject({
        ok: false,
        finding: { rule: "record-schema-unknown-family" },
      });

      const invalid = cloneRegistry(registry);
      registryWithFamily(invalid, "review-verdict").writable_version = 9;
      const badRegistry = readRecord({
        registry: invalid,
        expectedSchemaId: "review-verdict",
        raw: makeRecord(1),
        subject,
      });
      expect(badRegistry).toMatchObject({
        ok: false,
        finding: {
          rule: "record-schema-registry-invalid",
          subject: "review-verdict",
          reason: "writable-not-readable",
        },
      });
    });
  });

  describe("U-RECSCHEMA-005", () => {
    it.fails("read results are deterministic across calls and registry family ordering", async () => {
      const { readRecord } = await requireRecordSchemaModule();
      const registry = makeRegistry();
      const raw = makeRecord(3);
      const input = { registry, expectedSchemaId: "review-verdict", raw, subject };
      const first = readRecord(input);
      const second = readRecord(input);
      const reordered = readRecord({
        ...input,
        registry: { ...registry, families: [...registry.families].reverse() },
      });
      expect(second).toEqual(first);
      expect(reordered).toEqual(first);
    });
  });
});
