import { describe, expect, it } from "vitest";
import {
  type Finding,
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

function expectRule(result: unknown, rule: string, reason?: string): void {
  expect(result).toMatchObject({ rule, ...(reason ? { reason } : {}) });
}

function expectFinding(result: unknown, rule: string, expected: Partial<Finding>): void {
  expect(result).toMatchObject({ rule, ...expected });
}

describe("Issue #2098 Red: record schema writes and migration, candidates 006–013", () => {
  describe("U-RECSCHEMA-006", () => {
    it("only the writable revision is emitted and denied writes have no side effects", async () => {
      const { writeRecord } = await requireRecordSchemaModule();
      const registry = makeRegistry();

      for (const requestedRevision of [1, 3, "2"] as const) {
        const writes: Array<{ path: string; text: string }> = [];
        const result = writeRecord(
          {
            registry,
            schemaId: "review-verdict",
            subject,
            requestedRevision,
            body: { verdict: "PASS" },
          },
          { writeFile: (path, text) => writes.push({ path, text }) },
        );
        expect(result).toEqual({
          ok: false,
          finding: {
            rule: "record-write-version-denied",
            subject,
            reason: "not-writable-version",
            requested: requestedRevision,
            writable: 2,
          },
        });
        expect(writes).toEqual([]);
      }

      for (const requestedRevision of [2, undefined] as const) {
        const writes: Array<{ path: string; text: string }> = [];
        const result = writeRecord(
          {
            registry,
            schemaId: "review-verdict",
            subject,
            ...(requestedRevision === undefined ? {} : { requestedRevision }),
            body: { verdict: "PASS" },
          },
          { writeFile: (path, text) => writes.push({ path, text }) },
        );
        expect(result).toMatchObject({ ok: true, revision: 2 });
        expect(writes).toHaveLength(1);
        expect(JSON.parse(writes[0]?.text ?? "")).toMatchObject({ schema_revision: 2 });
      }
    });
  });

  describe("U-RECSCHEMA-007", () => {
    it("body cannot override the envelope and invalid families or registries do not write", async () => {
      const { writeRecord } = await requireRecordSchemaModule();
      const registry = makeRegistry();
      const invalidRegistry = cloneRegistry(registry);
      registryWithFamily(invalidRegistry, "review-verdict").writable_version = 9;
      const cases = [
        {
          registry,
          schemaId: "review-verdict",
          body: { schema_revision: 2, verdict: "PASS" },
          rule: "record-write-version-denied",
          reason: "envelope-in-body",
        },
        {
          registry,
          schemaId: "review-verdict",
          body: { schema_id: "review-verdict", verdict: "PASS" },
          rule: "record-write-version-denied",
          reason: "envelope-in-body",
        },
        {
          registry,
          schemaId: "no-such",
          body: { verdict: "PASS" },
          rule: "record-schema-unknown-family",
        },
        {
          registry: invalidRegistry,
          schemaId: "review-verdict",
          body: { verdict: "PASS" },
          rule: "record-schema-registry-invalid",
          reason: "writable-not-readable",
        },
      ];

      for (const testCase of cases) {
        const writes: Array<{ path: string; text: string }> = [];
        const result = writeRecord(
          {
            registry: testCase.registry,
            schemaId: testCase.schemaId,
            subject,
            body: testCase.body,
          },
          { writeFile: (path, text) => writes.push({ path, text }) },
        );
        expect(result).toMatchObject({ ok: false });
        if (result.ok) throw new Error("Expected write to be denied");
        expectRule(result.finding, testCase.rule, testCase.reason);
        expect(writes).toEqual([]);
      }
    });
  });

  describe("U-RECSCHEMA-008", () => {
    it("writes canonical bytes independent of input key order and round-trips through readRecord", async () => {
      const { readRecord, writeRecord } = await requireRecordSchemaModule();
      const registry = makeRegistry();
      const expectedText =
        '{\n  "schema_id": "review-verdict",\n  "schema_revision": 2,\n  "head": "abc",\n  "nested": {\n    "a": 2,\n    "b": 1\n  },\n  "verdict": "PASS"\n}\n';
      const body = { verdict: "PASS", head: "abc", nested: { b: 1, a: 2 } };
      const reversedBody = { nested: { a: 2, b: 1 }, head: "abc", verdict: "PASS" };
      const run = (value: Record<string, unknown>) => {
        const writes: Array<{ path: string; text: string }> = [];
        const result = writeRecord(
          { registry, schemaId: "review-verdict", subject: "docs/r.json", body: value },
          { writeFile: (path, text) => writes.push({ path, text }) },
        );
        return { result, writes };
      };

      const first = run(body);
      const second = run(reversedBody);
      expect(first.writes).toEqual([{ path: "docs/r.json", text: expectedText }]);
      expect(second.writes).toEqual(first.writes);
      const parsed = JSON.parse(first.writes[0]?.text ?? "") as unknown;
      expect(
        readRecord({ registry, expectedSchemaId: "review-verdict", raw: parsed, subject }),
      ).toEqual({
        ok: true,
        revision: 2,
        record: parsed,
      });
    });
  });

  describe("U-RECSCHEMA-009", () => {
    it("a successful write calls the injected writer once at the requested path", async () => {
      const { writeRecord } = await requireRecordSchemaModule();
      const writes: Array<{ path: string; text: string }> = [];
      const result = writeRecord(
        {
          registry: makeRegistry(),
          schemaId: "review-verdict",
          subject,
          body: { verdict: "PASS" },
        },
        { writeFile: (path, text) => writes.push({ path, text }) },
      );
      expect(writes).toHaveLength(1);
      expect(writes[0]?.path).toBe(subject);
      expect(result).toEqual({ ok: true, revision: 2, text: writes[0]?.text });
    });
  });

  describe("U-RECSCHEMA-010", () => {
    it("a writable bump requires a non-empty migration_ref field", async () => {
      const { checkWritableBump } = await requireRecordSchemaModule();
      const prev = makeRegistry();
      const exists = () => true;
      const variants: Array<{ label: string; next: unknown; rule: string; reason: string }> = [];

      for (const migrationRef of [null, ""] as const) {
        const next = cloneRegistry(prev);
        const family = registryWithFamily(next, "review-verdict");
        family.readable_versions = [1, 2, 3];
        family.writable_version = 3;
        family.migration_ref = migrationRef;
        variants.push({
          label: String(migrationRef),
          next,
          rule: "record-schema-bump-denied",
          reason: "migration-ref-absent",
        });
      }

      const missingRef = cloneRegistry(prev) as unknown as {
        registry_revision: 1;
        families: Array<Record<string, unknown>>;
      };
      const missingFamily = missingRef.families.find(
        (family) => family.schema_id === "review-verdict",
      );
      if (!missingFamily) throw new Error("Missing review-verdict fixture family");
      missingFamily.readable_versions = [1, 2, 3];
      missingFamily.writable_version = 3;
      delete missingFamily.migration_ref;
      variants.push({
        label: "missing migration_ref",
        next: missingRef,
        rule: "record-schema-registry-invalid",
        reason: "migration-ref-type",
      });

      for (const { next, rule, reason } of variants) {
        const findings = checkWritableBump(prev, next as SchemaRegistry, { exists });
        expect(findings).toEqual([
          expect.objectContaining({ rule, subject: "review-verdict", reason }),
        ]);
      }
    });
  });

  describe("U-RECSCHEMA-011", () => {
    it("validates migration reference format, range, existence, and repo-relative paths", async () => {
      const { checkWritableBump } = await requireRecordSchemaModule();
      const prev = makeRegistry();
      const makeNext = (migrationRef: unknown): SchemaRegistry => {
        const next = cloneRegistry(prev);
        const family = registryWithFamily(next, "review-verdict");
        family.readable_versions = [1, 2, 3];
        family.writable_version = 3;
        family.migration_ref = migrationRef as string | null;
        return next;
      };
      const variants: Array<{ ref: unknown; exists: boolean; reason?: string }> = [
        { ref: "docs/m.md", exists: true, reason: "migration-ref-format" },
        { ref: "docs/m.md#2-to-4", exists: true, reason: "migration-ref-range" },
        { ref: "docs/m.md#1-to-3", exists: true, reason: "migration-ref-range" },
        { ref: "docs/m.md#2-to-3", exists: false, reason: "migration-ref-not-found" },
        {
          ref: "docs/migration/record-schema/review-verdict.md#1-to-2",
          exists: true,
          reason: "migration-ref-range",
        },
        { ref: "docs/m.md#2-to-3", exists: true },
        ...[
          "C:/outside/m.md#2-to-3",
          "/outside/m.md#2-to-3",
          "../outside/m.md#2-to-3",
          "docs/../m.md#2-to-3",
          "docs\\m.md#2-to-3",
          "docs//m.md#2-to-3",
        ].map((ref) => ({ ref, exists: true, reason: "migration-ref-format" })),
      ];

      for (const { ref, exists, reason } of variants) {
        const findings = checkWritableBump(prev, makeNext(ref), { exists: () => exists });
        const familyFinding = findings.find((finding) => finding.subject === "review-verdict");
        if (reason) expectRule(familyFinding, "record-schema-bump-denied", reason);
        else expect(familyFinding).toBeUndefined();
        expect(findings.some((finding) => finding.subject === "receipt")).toBe(false);
      }
    });
  });

  describe("U-RECSCHEMA-012", () => {
    it("checks unchanged versions, new families, downgrade, multi-step bump, and registry invariants", async () => {
      const { checkWritableBump, validateSchemaRegistry } = await requireRecordSchemaModule();
      const prev = makeRegistry();
      const noPath = { exists: () => true };

      const readableOnly = cloneRegistry(prev);
      registryWithFamily(readableOnly, "review-verdict").readable_versions = [1, 2, 3];
      expect(checkWritableBump(prev, readableOnly, noPath)).toEqual([]);

      const newFamily = cloneRegistry(prev);
      newFamily.families.push({
        schema_id: "new-fam",
        readable_versions: [1],
        writable_version: 1,
        migration_ref: null,
      });
      expect(checkWritableBump(prev, newFamily, noPath)).toEqual([]);

      const lowered = cloneRegistry(prev);
      registryWithFamily(lowered, "review-verdict").writable_version = 1;
      const lowerFinding = checkWritableBump(prev, lowered, noPath).find(
        (finding) => finding.subject === "review-verdict",
      );
      expectFinding(lowerFinding, "record-schema-bump-denied", {
        subject: "review-verdict",
        reason: "writable-lowered",
      });

      const multiStepPrev = cloneRegistry(prev);
      registryWithFamily(multiStepPrev, "review-verdict").writable_version = 1;
      const multiStep = cloneRegistry(multiStepPrev);
      const multiFamily = registryWithFamily(multiStep, "review-verdict");
      multiFamily.readable_versions = [1, 2, 3];
      multiFamily.writable_version = 3;
      multiFamily.migration_ref = "docs/m.md#1-to-3";
      expect(checkWritableBump(multiStepPrev, multiStep, noPath)).toEqual([]);

      const invalidCases: Array<{ registry: SchemaRegistry; reason: string; subject?: string }> =
        [];
      const badId = cloneRegistry(prev);
      registryWithFamily(badId, "review-verdict").schema_id = "Bad_ID";
      invalidCases.push({ registry: badId, reason: "schema-id-format", subject: "Bad_ID" });

      const duplicate = cloneRegistry(prev);
      duplicate.families.push(structuredClone(registryWithFamily(duplicate, "review-verdict")));
      invalidCases.push({ registry: duplicate, reason: "duplicate-schema-id" });

      const empty = cloneRegistry(prev);
      registryWithFamily(empty, "review-verdict").readable_versions = [];
      invalidCases.push({ registry: empty, reason: "readable-empty" });

      for (const readable of [[2, 1], [1, 1], [0, 1], [1.5]]) {
        const invalid = cloneRegistry(prev);
        registryWithFamily(invalid, "review-verdict").readable_versions = readable;
        invalidCases.push({ registry: invalid, reason: "readable-not-ascending-integers" });
      }

      const writableNotReadable = cloneRegistry(prev);
      registryWithFamily(writableNotReadable, "review-verdict").writable_version = 9;
      invalidCases.push({ registry: writableNotReadable, reason: "writable-not-readable" });

      const wrongMigrationType = cloneRegistry(prev) as unknown as {
        registry_revision: 1;
        families: Array<Record<string, unknown>>;
      };
      const wrongMigrationFamily = wrongMigrationType.families.find(
        (family) => family.schema_id === "review-verdict",
      );
      if (!wrongMigrationFamily) throw new Error("Missing review-verdict fixture family");
      wrongMigrationFamily.migration_ref = 3;
      invalidCases.push({
        registry: wrongMigrationType as unknown as SchemaRegistry,
        reason: "migration-ref-type",
      });

      for (const {
        registry,
        reason,
        subject: expectedSubject = "review-verdict",
      } of invalidCases) {
        const direct = validateSchemaRegistry(registry);
        expect(direct).toContainEqual(
          expect.objectContaining({
            rule: "record-schema-registry-invalid",
            subject: expectedSubject,
            reason,
          }),
        );
        const findings = checkWritableBump(prev, registry, noPath);
        expect(findings).toEqual(direct);
      }
    });
  });

  describe("U-RECSCHEMA-013", () => {
    it("reports only the invalid family's bump and keeps findings sorted", async () => {
      const { checkWritableBump } = await requireRecordSchemaModule();
      const prev = makeRegistry();
      const next = cloneRegistry(prev);
      const review = registryWithFamily(next, "review-verdict");
      review.readable_versions = [1, 2, 3];
      review.writable_version = 3;
      review.migration_ref = "docs/m.md#2-to-3";
      const receipt = registryWithFamily(next, "receipt");
      receipt.readable_versions = [1, 2];
      receipt.writable_version = 2;
      receipt.migration_ref = null;

      const findings = checkWritableBump(prev, next, { exists: () => true });
      expect(findings).toEqual([
        {
          rule: "record-schema-bump-denied",
          subject: "receipt",
          reason: "migration-ref-absent",
        },
      ]);
      review.migration_ref = null;
      const twoFindings = checkWritableBump(prev, next, { exists: () => true });
      expect(twoFindings.map(({ rule, subject }) => [rule, subject])).toEqual([
        ["record-schema-bump-denied", "receipt"],
        ["record-schema-bump-denied", "review-verdict"],
      ]);
    });
  });
});
