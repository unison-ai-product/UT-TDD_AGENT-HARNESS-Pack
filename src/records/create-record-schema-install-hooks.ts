import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  applyGateRunEnvelopeBackfill,
  type GateRunEnvelopeBackfill,
  planGateRunEnvelopeBackfill,
} from "../gate/run-evidence-backfill.ts";
import { GATE_RUN_EVIDENCE_SCHEMA_ID } from "../gate/run-evidence-envelope.ts";
import {
  checkRecordSchemaBeforeSwitch,
  compareCodePoints,
  errorCode,
  type InventoryFs,
  nodeSnapshotPublishFs,
  publishRecordSchemaSnapshot,
  RECORD_ROOTS,
  RECORD_SCHEMA_REGISTRY,
  type RecordSchemaConfig,
  type RecordSchemaInstallHooks,
  type RecordSchemaSnapshot,
  readRecordSchemaSnapshot,
  removePublishedRecordSchemaSnapshot,
  type SnapshotRead,
} from "./record-inventory.ts";
import { ConsumerRecordSchemaIncompatibilityError } from "./record-schema-install-error.ts";

/**
 * 更新の FROM (今動いている世代の snapshot) が envelope の writer より前か (L6 §13)。snapshot が無い、または
 * その登録簿に gate-run-evidence の family が無ければ、FROM の runtime は envelope を書いていない。
 * 記録の内容ではなく install の状態 (snapshot は更新ごとに記録の外へ公開される) だけで決める。
 */
function fromPredatesEnvelopeWriter(active: SnapshotRead): boolean {
  if (active.kind === "absent") return true;
  if (active.kind !== "ok") return false;
  return !active.snapshot.registry.families.some(
    (f) => f.schema_id === GATE_RUN_EVIDENCE_SCHEMA_ID,
  );
}

/** 計画にある file の読み取りだけを計画後の内容に差し替える。存在・種別・列挙は実 fs のまま。読んだ計画を記録する。 */
function withPlannedContent(
  fs: InventoryFs,
  plan: readonly GateRunEnvelopeBackfill[],
  inspected: Set<GateRunEnvelopeBackfill>,
): InventoryFs {
  const byPath = new Map(plan.map((entry) => [entry.path, entry]));
  return {
    lstat: (path) => fs.lstat(path),
    readdir: (path) => fs.readdir(path),
    readFile(path) {
      const entry = byPath.get(resolve(path));
      if (!entry) return fs.readFile(path);
      inspected.add(entry);
      return entry.after;
    },
  };
}

export function createRecordSchemaInstallHooks(input: {
  readonly config?: RecordSchemaConfig;
  readonly runtimeRoot: string;
  readonly consumerRoot: string;
  readonly operationId: string;
  readonly platform: NodeJS.Platform;
  readonly priorGeneration: () => string | undefined;
  readonly fault?: (barrier: string) => void;
}): RecordSchemaInstallHooks {
  const config = input.config ?? { registry: RECORD_SCHEMA_REGISTRY, roots: RECORD_ROOTS };
  const fs = nodeSnapshotPublishFs(input.platform);
  let published: ReturnType<typeof publishRecordSchemaSnapshot> | undefined;
  return {
    checkRecordSchema: () => {
      input.fault?.("checkRecordSchema");
      const generationId = input.priorGeneration();
      const activeSnapshot = generationId
        ? readRecordSchemaSnapshot({ runtimeRoot: input.runtimeRoot, generationId }, fs)
        : { kind: "absent" as const };
      // 検査の前に tree を変えない (L6 §3、record-schema-compat.md §8): backfill は計画だけ作り、
      // 列挙はその内容を読んだものとして判定する。書くのは許可が記録された後で、列挙が読んだ分だけ。
      const plan = fromPredatesEnvelopeWriter(activeSnapshot)
        ? planGateRunEnvelopeBackfill(input.consumerRoot)
        : [];
      const inspected = new Set<GateRunEnvelopeBackfill>();
      const barriers = { count: 0 };
      const decision = checkRecordSchemaBeforeSwitch(
        {
          executingRegistry: config.registry,
          executingRoots: config.roots,
          activeSnapshot,
          consumerRoot: input.consumerRoot,
          runtimeRoot: input.runtimeRoot,
        },
        {
          fs: withPlannedContent(nodeInventoryFs(), plan, inspected),
          gate: { proceed: () => (barriers.count += 1) },
        },
      );
      if (!decision.allowStart || barriers.count !== 1)
        throw new ConsumerRecordSchemaIncompatibilityError(decision.findings);
      applyGateRunEnvelopeBackfill(plan.filter((entry) => inspected.has(entry)));
    },
    publishRecordSchemaSnapshot: (bundle) => {
      const snapshot: RecordSchemaSnapshot = {
        schema: "ut-tdd.record-schema-snapshot.v1",
        generation_id: bundle.identity.generation_id,
        registry: config.registry,
        record_roots: [...new Set(config.roots)].sort(compareCodePoints),
      };
      try {
        published = publishRecordSchemaSnapshot(
          { runtimeRoot: input.runtimeRoot, snapshot, operationId: input.operationId },
          fs,
        );
      } catch (error) {
        if (error instanceof Error && error.message === "record-schema-snapshot-invalid")
          throw new ConsumerRecordSchemaIncompatibilityError([
            { rule: "record-schema-snapshot-invalid", subject: "record-schema" },
          ]);
        throw error;
      }
      input.fault?.("publishRecordSchemaSnapshot");
    },
    cleanupPublishedRecordSchemaSnapshot: () => {
      if (!published) return;
      removePublishedRecordSchemaSnapshot(published, fs);
      published = undefined;
    },
  };
}

export function nodeInventoryFs(): InventoryFs {
  return {
    lstat(path) {
      try {
        const stat = lstatSync(path);
        if (stat.isSymbolicLink()) return "symlink";
        if (stat.isDirectory()) return "directory";
        if (stat.isFile()) return "file";
        return "other";
      } catch (error) {
        if (errorCode(error) === "ENOENT") return null;
        throw error;
      }
    },
    readdir: (path) => readdirSync(path),
    readFile: (path) => readFileSync(path, "utf8"),
  };
}
