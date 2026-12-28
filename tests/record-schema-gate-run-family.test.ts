import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildGateRunEvidence } from "../src/gate/run-evidence.ts";
import {
  applyGateRunEnvelopeBackfill,
  backfillGateRunEnvelopes,
  planGateRunEnvelopeBackfill,
} from "../src/gate/run-evidence-backfill.ts";
import { GATE_RUN_TMP_PREFIX } from "../src/gate/run-evidence-envelope.ts";
import {
  createRecordSchemaInstallHooks,
  nodeInventoryFs,
} from "../src/records/create-record-schema-install-hooks.ts";
import {
  collectRecordInventory,
  nodeSnapshotPublishFs,
  publishRecordSchemaSnapshot,
  RECORD_ROOTS,
  RECORD_SCHEMA_REGISTRY,
} from "../src/records/record-inventory.ts";
import { ConsumerRecordSchemaIncompatibilityError } from "../src/records/record-schema-install-error.ts";
import {
  readRecord,
  type SchemaRegistry,
  startUpgrade,
  validateSchemaRegistry,
} from "../src/records/schema-compat.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

// CANDIDATE-U-RSUPG-019〜022 (L6 record-schema-update-gate.md §13)。最初の family: gate-run-evidence。
const ROOT = ".ut-tdd/gate_runs";
const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function consumerRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "gate-run-family-"));
  cleanups.push(dir);
  mkdirSync(join(dir, ROOT), { recursive: true });
  return dir;
}

function inventoryOf(dir: string) {
  return collectRecordInventory({ consumerRoot: dir, roots: RECORD_ROOTS }, nodeInventoryFs());
}

function upgrade(dir: string, next: SchemaRegistry = RECORD_SCHEMA_REGISTRY) {
  return startUpgrade({ next, installed: inventoryOf(dir) }, { proceed: () => {} });
}

describe("gate-run-evidence family", () => {
  it("CANDIDATE-U-RSUPG-019: tracked registry equals the code constant and is valid", () => {
    const tracked = JSON.parse(
      readFileSync(
        join(headSnapshotRoot(), "dev/docs/governance/record-schema-registry.json"),
        "utf8",
      ),
    ) as SchemaRegistry;
    expect(tracked).toEqual(RECORD_SCHEMA_REGISTRY);
    expect(tracked.families).toEqual([
      {
        schema_id: "gate-run-evidence",
        readable_versions: [1],
        writable_version: 1,
        migration_ref: null,
      },
    ]);
    expect(RECORD_ROOTS).toEqual([ROOT]);
    expect(validateSchemaRegistry(tracked)).toEqual([]);
  });

  it("CANDIDATE-U-RSUPG-020: the writer emits the envelope and keeps schema_version", () => {
    const evidence = buildGateRunEvidence({ repoRoot: "x", gateId: "G1", status: "passed" });
    expect(evidence.schema_id).toBe("gate-run-evidence");
    expect(evidence.schema_revision).toBe(1);
    expect(evidence.schema_version).toBe(1);
    const read = readRecord({
      registry: RECORD_SCHEMA_REGISTRY,
      expectedSchemaId: "gate-run-evidence",
      raw: JSON.parse(JSON.stringify(evidence)),
      subject: "r.json",
    });
    expect(read.ok).toBe(true);
  });

  function strippedCurrentWriterOutput(): Record<string, unknown> {
    const {
      schema_id: _id,
      schema_revision: _rev,
      ...rest
    } = buildGateRunEvidence({
      repoRoot: "x",
      gateId: "g",
      status: "pass",
      checkedAt: new Date().toISOString(),
    } as never);
    return rest;
  }
  const LEGACY = {
    schema_version: 1,
    gate_run_id: "a",
    gate_id: "g",
    checked_at: "2026-12-01T00:00:00.000Z",
  };

  it("CANDIDATE-U-RSUPG-021: the inventory never accepts an envelope-less record", () => {
    const dir = consumerRoot();
    writeFileSync(join(dir, ROOT, "legacy.json"), JSON.stringify(LEGACY));
    const inventory = inventoryOf(dir);
    expect(inventory.records).toEqual([]);
    expect(inventory.allRecordPaths).toEqual([`${ROOT}/legacy.json`]);
    expect(upgrade(dir).allowStart).toBe(false);
  });

  it("CANDIDATE-U-RSUPG-021: backfill adds the envelope once and is idempotent", () => {
    const dir = consumerRoot();
    writeFileSync(join(dir, ROOT, "legacy.json"), JSON.stringify(LEGACY));
    expect(backfillGateRunEnvelopes(dir)).toEqual([`${ROOT}/legacy.json`]);
    const after = readFileSync(join(dir, ROOT, "legacy.json"), "utf8");
    expect(JSON.parse(after)).toEqual({
      schema_id: "gate-run-evidence",
      schema_revision: 1,
      ...LEGACY,
    });
    expect(inventoryOf(dir).records).toEqual([
      { path: `${ROOT}/legacy.json`, schema_id: "gate-run-evidence", schema_revision: 1 },
    ]);
    expect(upgrade(dir).allowStart).toBe(true);
    expect(backfillGateRunEnvelopes(dir)).toEqual([]);
    expect(readFileSync(join(dir, ROOT, "legacy.json"), "utf8")).toBe(after);
    expect(readdirSync(join(dir, ROOT))).toEqual(["legacy.json"]);

    writeFileSync(
      join(dir, ROOT, "future.json"),
      JSON.stringify({ schema_id: "gate-run-evidence", schema_revision: 2 }),
    );
    const blocked = upgrade(dir);
    expect(blocked.allowStart).toBe(false);
    expect(blocked.findings.map((f) => f.reason)).toContain("version-not-readable");
  });

  // 直接呼んだ backfill は記録の内容だけを見る (必須 key が全て string なら補う)。現行 writer の出力から
  // envelope を削ったものは内容では過去の記録と区別できないので、ここではなく下の FROM の oracle で拒否を検証する。
  it("CANDIDATE-U-RSUPG-021: backfill leaves every other envelope-less or broken .json untouched", () => {
    const bodies = [
      `{"schema_version":2,"gate_run_id":"a","gate_id":"g","checked_at":"t"}`,
      "{broken",
      `[1]`,
      `{"schema_version":1,"schema_revision":2}`,
      `{"schema_version":1,"schema_revision":1}`,
      `{"schema_version":1}`,
      ...["gate_run_id", "gate_id", "checked_at"].flatMap((key) => [
        JSON.stringify({ ...LEGACY, [key]: undefined }),
        JSON.stringify({ ...LEGACY, [key]: 42 }),
      ]),
    ];
    for (const body of bodies) {
      const dir = consumerRoot();
      writeFileSync(join(dir, ROOT, "x.json"), body);
      expect(backfillGateRunEnvelopes(dir)).toEqual([]);
      expect(readFileSync(join(dir, ROOT, "x.json"), "utf8")).toBe(body);
      const inventory = inventoryOf(dir);
      expect(inventory.records).toEqual([]);
      expect(inventory.allRecordPaths).toEqual([`${ROOT}/x.json`]);
      expect(upgrade(dir).allowStart).toBe(false);
    }
  });

  // (i) 現行 writer の出力から envelope を全て削ったもの。内容では過去の記録と区別できないので、直接呼ぶと (a) と同じく補われる。
  it("CANDIDATE-U-RSUPG-021: (i) direct backfill repairs a stripped current-writer record like (a)", () => {
    const dir = consumerRoot();
    const stripped = JSON.parse(JSON.stringify(strippedCurrentWriterOutput()));
    expect(stripped.schema_id).toBeUndefined();
    expect(stripped.schema_revision).toBeUndefined();
    writeFileSync(join(dir, ROOT, "x.json"), `${JSON.stringify(stripped, null, 2)}\n`);
    const before = inventoryOf(dir);
    expect(before.records).toEqual([]);
    expect(before.allRecordPaths).toEqual([`${ROOT}/x.json`]);
    expect(upgrade(dir).allowStart).toBe(false);

    expect(backfillGateRunEnvelopes(dir)).toEqual([`${ROOT}/x.json`]);
    const after = readFileSync(join(dir, ROOT, "x.json"), "utf8");
    expect(JSON.parse(after)).toEqual({
      schema_id: "gate-run-evidence",
      schema_revision: 1,
      ...stripped,
    });
    expect(readdirSync(join(dir, ROOT))).toEqual(["x.json"]);
    expect(inventoryOf(dir).records).toEqual([
      { path: `${ROOT}/x.json`, schema_id: "gate-run-evidence", schema_revision: 1 },
    ]);
    expect(upgrade(dir).allowStart).toBe(true);
    expect(backfillGateRunEnvelopes(dir)).toEqual([]);
    expect(readFileSync(join(dir, ROOT, "x.json"), "utf8")).toBe(after);
  });

  it("CANDIDATE-U-RSUPG-021: schema_id without schema_revision is not legacy and blocks", () => {
    const dir = consumerRoot();
    writeFileSync(
      join(dir, ROOT, "x.json"),
      `{"schema_version":1,"schema_id":"gate-run-evidence"}`,
    );
    expect(inventoryOf(dir).records).toEqual([
      { path: `${ROOT}/x.json`, schema_id: "gate-run-evidence", schema_revision: null },
    ]);
    const decision = upgrade(dir);
    expect(decision.allowStart).toBe(false);
    expect(decision.findings.map((f) => f.reason)).toContain("envelope-missing");
  });

  it("CANDIDATE-U-RSUPG-022: only root-level regular .tmp- files are ignored", () => {
    const dir = consumerRoot();
    writeFileSync(join(dir, ROOT, `${GATE_RUN_TMP_PREFIX}abc`), "partial");
    expect(inventoryOf(dir).allRecordPaths).toEqual([]);
    expect(upgrade(dir).allowStart).toBe(true);

    mkdirSync(join(dir, ROOT, "sub"));
    writeFileSync(join(dir, ROOT, "sub", `${GATE_RUN_TMP_PREFIX}nested`), "x");
    expect(inventoryOf(dir).allRecordPaths).toEqual([`${ROOT}/sub/${GATE_RUN_TMP_PREFIX}nested`]);
    expect(upgrade(dir).allowStart).toBe(false);
  });

  it("CANDIDATE-U-RSUPG-022: a .tmp-*.json file is an ordinary record and an unsupported one blocks", () => {
    const dir = consumerRoot();
    const name = `${GATE_RUN_TMP_PREFIX}abc.json`;
    writeFileSync(
      join(dir, ROOT, name),
      JSON.stringify({ schema_id: "gate-run-evidence", schema_revision: 2 }),
    );
    expect(inventoryOf(dir).records).toEqual([
      { path: `${ROOT}/${name}`, schema_id: "gate-run-evidence", schema_revision: 2 },
    ]);
    const decision = upgrade(dir);
    expect(decision.allowStart).toBe(false);
    expect(decision.findings.map((f) => f.reason)).toContain("version-not-readable");

    mkdirSync(join(dir, ROOT, "sub"));
    writeFileSync(
      join(dir, ROOT, "sub", name),
      JSON.stringify({ schema_id: "gate-run-evidence", schema_revision: 2 }),
    );
    expect(inventoryOf(dir).records).toHaveLength(2);
  });

  it("CANDIDATE-U-RSUPG-022: a .tmp- symlink is still counted", () => {
    const dir = consumerRoot();
    try {
      symlinkSync(join(dir, ROOT), join(dir, ROOT, `${GATE_RUN_TMP_PREFIX}link`), "junction");
    } catch {
      return; // symlink 作成権限が無い環境では対象外
    }
    expect(inventoryOf(dir).allRecordPaths).toContain(`${ROOT}/${GATE_RUN_TMP_PREFIX}link`);
  });
  describe("CANDIDATE-U-RSUPG-021: backfill is gated by the upgrade FROM state", () => {
    const stripped = () => `${JSON.stringify(strippedCurrentWriterOutput(), null, 2)}\n`;
    function hooksWith(dir: string, from: "absent" | "with-family" | "without-family") {
      const runtimeRoot = join(dir, ".ut-tdd", "runtime");
      mkdirSync(runtimeRoot, { recursive: true });
      if (from !== "absent")
        publishRecordSchemaSnapshot(
          {
            runtimeRoot,
            operationId: "from",
            snapshot: {
              schema: "ut-tdd.record-schema-snapshot.v1",
              generation_id: "gen-from",
              registry:
                from === "with-family"
                  ? RECORD_SCHEMA_REGISTRY
                  : { registry_revision: 1, families: [] },
              record_roots: [ROOT],
            },
          },
          nodeSnapshotPublishFs(process.platform),
        );
      return createRecordSchemaInstallHooks({
        runtimeRoot,
        consumerRoot: dir,
        operationId: "op",
        platform: process.platform,
        priorGeneration: () => (from === "absent" ? undefined : "gen-from"),
      });
    }

    it("FROM already has the writer: an envelope-less record is rejected and never repaired", () => {
      const dir = consumerRoot();
      const body = stripped();
      writeFileSync(join(dir, ROOT, "x.json"), body);
      expect(() => hooksWith(dir, "with-family").checkRecordSchema()).toThrow(
        ConsumerRecordSchemaIncompatibilityError,
      );
      expect(readFileSync(join(dir, ROOT, "x.json"), "utf8")).toBe(body);
      expect(readdirSync(join(dir, ROOT))).toEqual(["x.json"]);
    });

    it("FROM predates the writer: the same content is backfilled once", () => {
      for (const from of ["absent", "without-family"] as const) {
        const dir = consumerRoot();
        writeFileSync(join(dir, ROOT, "x.json"), stripped());
        expect(() => hooksWith(dir, from).checkRecordSchema()).not.toThrow();
        const after = readFileSync(join(dir, ROOT, "x.json"), "utf8");
        expect(JSON.parse(after).schema_id).toBe("gate-run-evidence");
        expect(backfillGateRunEnvelopes(dir)).toEqual([]);
      }
    });

    // L6 §3 / §4 手順 3、record-schema-compat.md §8: 検査の前に tree を変えない。拒否されたら (a) も byte 不変。
    for (const [label, other, reason] of [
      ["a broken JSON", "{broken", "upgrade-inventory-incomplete"],
      [
        "an unreadable revision",
        JSON.stringify({ schema_id: "gate-run-evidence", schema_revision: 2 }),
        "version-not-readable",
      ],
    ] as const) {
      it(`FROM predates the writer: a legacy record next to ${label} is left byte-identical on rejection`, () => {
        const dir = consumerRoot();
        const legacy = JSON.stringify(LEGACY);
        writeFileSync(join(dir, ROOT, "a.json"), legacy);
        writeFileSync(join(dir, ROOT, "z.json"), other);
        let thrown: unknown;
        try {
          hooksWith(dir, "absent").checkRecordSchema();
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(ConsumerRecordSchemaIncompatibilityError);
        expect((thrown as Error).message).toContain(reason);
        expect(readFileSync(join(dir, ROOT, "a.json"), "utf8")).toBe(legacy);
        expect(readFileSync(join(dir, ROOT, "z.json"), "utf8")).toBe(other);
        expect(readdirSync(join(dir, ROOT)).sort()).toEqual(["a.json", "z.json"]);
      });
    }

    it("after the upgrade completed (FROM has the family) a later envelope loss is not repaired", () => {
      const dir = consumerRoot();
      writeFileSync(join(dir, ROOT, "x.json"), stripped());
      hooksWith(dir, "absent").checkRecordSchema();
      const body = stripped();
      writeFileSync(join(dir, ROOT, "x.json"), body);
      expect(() => hooksWith(dir, "with-family").checkRecordSchema()).toThrow(
        ConsumerRecordSchemaIncompatibilityError,
      );
      expect(readFileSync(join(dir, ROOT, "x.json"), "utf8")).toBe(body);
    });

    // L6 §13「root 直下の通常の .json」: root・その祖先・各 entry のリンクはたどらず、拒否される配置には書かない。
    function linkedLayout(link: "root" | "ancestor" | "entry") {
      const dir = mkdtempSync(join(tmpdir(), "gate-run-family-"));
      const outside = mkdtempSync(join(tmpdir(), "gate-run-outside-"));
      cleanups.push(dir, outside);
      const body = stripped();
      const target =
        link === "ancestor" ? join(outside, "gate_runs", "x.json") : join(outside, "x.json");
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, body);
      try {
        if (link === "ancestor") symlinkSync(outside, join(dir, ".ut-tdd"), "junction");
        else if (link === "root") {
          mkdirSync(join(dir, ".ut-tdd"));
          symlinkSync(outside, join(dir, ROOT), "junction");
        } else {
          mkdirSync(join(dir, ROOT), { recursive: true });
          symlinkSync(target, join(dir, ROOT, "x.json"), "file");
        }
      } catch {
        return null; // リンク作成権限が無い環境では対象外
      }
      return { dir, target, body };
    }

    for (const link of ["root", "ancestor", "entry"] as const) {
      it(`a linked ${link} is never followed by the backfill and the target keeps its bytes`, () => {
        const layout = linkedLayout(link);
        if (layout === null) return;
        expect(backfillGateRunEnvelopes(layout.dir)).toEqual([]);
        expect(readFileSync(layout.target, "utf8")).toBe(layout.body);
        expect(() => hooksWith(layout.dir, "absent").checkRecordSchema()).toThrow(
          ConsumerRecordSchemaIncompatibilityError,
        );
        expect(readFileSync(layout.target, "utf8")).toBe(layout.body);
      });
    }

    it("a root swapped for a link after the plan is not written by the apply", () => {
      const dir = consumerRoot();
      const outside = mkdtempSync(join(tmpdir(), "gate-run-outside-"));
      cleanups.push(outside);
      const body = stripped();
      writeFileSync(join(dir, ROOT, "x.json"), body);
      const plan = planGateRunEnvelopeBackfill(dir);
      expect(plan).toHaveLength(1);
      writeFileSync(join(outside, "x.json"), body);
      renameSync(join(dir, ROOT), join(dir, ".ut-tdd", "gate_runs_moved"));
      try {
        symlinkSync(outside, join(dir, ROOT), "junction");
      } catch {
        return; // リンク作成権限が無い環境では対象外
      }
      expect(applyGateRunEnvelopeBackfill(plan)).toEqual([]);
      expect(readFileSync(join(outside, "x.json"), "utf8")).toBe(body);
      expect(readdirSync(outside)).toEqual(["x.json"]);
    });
  });
});
