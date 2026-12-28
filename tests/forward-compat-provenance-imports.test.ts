/**
 * Issue #2319 / UTV4-FR-095 / UTV4-AC-111 (a)(b): 2.0.0 互換の予約の Red tests。
 * Contract: dev/docs/design/harness/L6-function-design/forward-compat-reservation.md §4, §5。
 * Oracle: dev/docs/test-design/harness/L7-unit/L7-forward-compat-reservation-test-design.md (CANDIDATE-U-FCR-001〜009)。
 * 実装はこの Red PR では置かない。Green で各 `it.fails` を `it` に戻し、assertion は変えない。
 */

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { loadIfPresent } from "./support/human-free-acceptance-fixtures.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

const PROVENANCE_PATH = "src/lint/forward-compat-record-provenance.ts";
const IMPORTS_PATH = "src/lint/forward-compat-storage-imports.ts";
// 実在しない module を tsc で止めないため、specifier は変数に置く (Green で module が現れる)。
const PROVENANCE_SPEC = pathToFileURL(join(headSnapshotRoot(), PROVENANCE_PATH)).href;
const IMPORTS_SPEC = pathToFileURL(join(headSnapshotRoot(), IMPORTS_PATH)).href;

type Finding = { rule: string; subject: string; field?: string };

type RecordInput = { path: string; schema_id: string; raw: unknown };

type ProvenanceModule = {
  checkRecordProvenance(input: { registry: unknown; records: RecordInput[] }): Finding[];
};

type StorageConfig = {
  interface_module: string;
  implementations: string[];
  allowed_importers: string[];
};

type StorageModule = {
  checkStorageImports(input: {
    imports: { from: string; specifier: string }[];
    config: StorageConfig;
  }): Finding[];
};

async function loadProvenance(): Promise<Partial<ProvenanceModule>> {
  return loadIfPresent<ProvenanceModule>(PROVENANCE_PATH, () => import(PROVENANCE_SPEC));
}

async function loadStorage(): Promise<Partial<StorageModule>> {
  return loadIfPresent<StorageModule>(IMPORTS_PATH, () => import(IMPORTS_SPEC));
}

const REGISTRY = {
  registry_revision: 1,
  families: [
    {
      schema_id: "memory-entry",
      readable_versions: [1],
      writable_version: 1,
      migration_ref: null,
    },
  ],
};

type Writer = {
  operator_id?: unknown;
  machine_id?: unknown;
  lane?: { provider?: unknown; session_id?: unknown };
};

const OK_WRITER: Writer = {
  operator_id: "op_0123456789abcdef",
  machine_id: "00000000-0000-4000-8000-000000000001",
  lane: { provider: "claude", session_id: "session-a" },
};

function okWriter(): Writer {
  return structuredClone(OK_WRITER);
}

function recordWith(writer: unknown, path = "memory/rec.json"): RecordInput {
  return {
    path,
    schema_id: "memory-entry",
    raw: { schema_id: "memory-entry", schema_revision: 1, writer },
  };
}

function recordWithSession(sessionId: unknown): RecordInput {
  const writer = okWriter();
  if (writer.lane) writer.lane.session_id = sessionId;
  return recordWith(writer);
}

describe("Issue #2319 Red: UTV4-AC-111 (a) — 記録の書き手の欄", () => {
  it("CANDIDATE-U-FCR-001 正しい記録 (rec-ok) は finding なし", async () => {
    const impl = await loadProvenance();
    const result = impl.checkRecordProvenance?.({
      registry: REGISTRY,
      records: [recordWith(okWriter())],
    });
    expect(result).toEqual([]);
  });

  it("CANDIDATE-U-FCR-002 writer が無い記録は record-writer-missing (path 付き)", async () => {
    const impl = await loadProvenance();
    const record: RecordInput = {
      path: "memory/rec.json",
      schema_id: "memory-entry",
      raw: { schema_id: "memory-entry", schema_revision: 1 },
    };
    const result = impl.checkRecordProvenance?.({ registry: REGISTRY, records: [record] });
    expect(result).toEqual([{ rule: "record-writer-missing", subject: "memory/rec.json" }]);
  });

  it.each([
    "operator_id",
    "machine_id",
    "lane.session_id",
  ])("CANDIDATE-U-FCR-003 %s が欠けた記録は record-writer-field-missing (欄名を載せる)", async (field) => {
    const impl = await loadProvenance();
    const writer = okWriter();
    if (field === "operator_id") delete writer.operator_id;
    else if (field === "machine_id") delete writer.machine_id;
    else if (writer.lane) delete writer.lane.session_id;
    const result = impl.checkRecordProvenance?.({
      registry: REGISTRY,
      records: [recordWith(writer)],
    });
    expect(result).toEqual([
      { rule: "record-writer-field-missing", subject: "memory/rec.json", field },
    ]);
  });

  it.each([
    ["operator_id", "alice"],
    ["machine_id", "not-a-uuid"],
    ["lane.provider", "gemini"],
  ])("CANDIDATE-U-FCR-004 %s の形が違う記録は record-writer-field-malformed", async (field, value) => {
    const impl = await loadProvenance();
    const writer = okWriter();
    if (field === "operator_id") writer.operator_id = value;
    else if (field === "machine_id") writer.machine_id = value;
    else if (writer.lane) writer.lane.provider = value;
    const result = impl.checkRecordProvenance?.({
      registry: REGISTRY,
      records: [recordWith(writer)],
    });
    expect(result).toEqual([
      { rule: "record-writer-field-malformed", subject: "memory/rec.json", field },
    ]);
  });

  it.each([
    ["空文字", ""],
    ["数値", 123],
    ["null", null],
    ["65 文字の英数字", "a".repeat(65)],
    ["先頭が記号", "-abc"],
  ])("CANDIDATE-U-FCR-004 session_id が %s なら record-writer-field-malformed", async (_label, value) => {
    const impl = await loadProvenance();
    const result = impl.checkRecordProvenance?.({
      registry: REGISTRY,
      records: [recordWithSession(value)],
    });
    expect(result).toEqual([
      {
        rule: "record-writer-field-malformed",
        subject: "memory/rec.json",
        field: "lane.session_id",
      },
    ]);
  });

  it.each([
    "alice",
    "session-a.1_b",
  ])("CANDIDATE-U-FCR-004 session_id %s は形に合うので受理する", async (value) => {
    const impl = await loadProvenance();
    const result = impl.checkRecordProvenance?.({
      registry: REGISTRY,
      records: [recordWithSession(value)],
    });
    expect(result).toEqual([]);
  });

  it.each([
    ["someone@example.invalid", "@ を含む"],
    ["C:\\Users\\x\\y", "path 風"],
    ["first last", "空白を含む"],
  ])("CANDIDATE-U-FCR-005 session_id が個人識別子の形 (%s、%s) なら record-writer-pii-shaped", async (value) => {
    const impl = await loadProvenance();
    const result = impl.checkRecordProvenance?.({
      registry: REGISTRY,
      records: [recordWithSession(value)],
    });
    expect(result).toEqual([
      { rule: "record-writer-pii-shaped", subject: "memory/rec.json", field: "lane.session_id" },
    ]);
    expect(JSON.stringify(result)).not.toContain(value);
  });

  it("CANDIDATE-U-FCR-006 記録 0 件は finding なしで例外を投げない", async () => {
    const impl = await loadProvenance();
    expect(() => impl.checkRecordProvenance?.({ registry: REGISTRY, records: [] })).not.toThrow();
    expect(impl.checkRecordProvenance?.({ registry: REGISTRY, records: [] })).toEqual([]);
  });

  it("CANDIDATE-U-FCR-006 schema_revision が無い記録は record-envelope-missing", async () => {
    const impl = await loadProvenance();
    const record: RecordInput = {
      path: "memory/rec.json",
      schema_id: "memory-entry",
      raw: { schema_id: "memory-entry", writer: okWriter() },
    };
    const result = impl.checkRecordProvenance?.({ registry: REGISTRY, records: [record] });
    expect(result).toEqual([{ rule: "record-envelope-missing", subject: "memory/rec.json" }]);
  });

  it("CANDIDATE-U-FCR-006 登録簿に無い family の記録は本書の finding を出さない", async () => {
    const impl = await loadProvenance();
    const record: RecordInput = {
      path: "other/rec.json",
      schema_id: "unknown-family",
      raw: { schema_id: "unknown-family" },
    };
    const result = impl.checkRecordProvenance?.({ registry: REGISTRY, records: [record] });
    expect(result).toEqual([]);
  });
});

describe("Issue #2319 Red: UTV4-AC-111 (b) — 保存先の import の限定", () => {
  const CONFIG: StorageConfig = {
    interface_module: "src/state/state-store.ts",
    implementations: ["src/state/file-store.ts"],
    allowed_importers: ["src/state/file-store.ts", "src/composition-root.ts"],
  };

  it("CANDIDATE-U-FCR-007 許可された import だけなら finding なし", async () => {
    const impl = await loadStorage();
    const result = impl.checkStorageImports?.({
      imports: [
        { from: "src/state/file-store.ts", specifier: "src/state/file-store.ts" },
        { from: "src/composition-root.ts", specifier: "src/state/file-store.ts" },
      ],
      config: CONFIG,
    });
    expect(result).toEqual([]);
  });

  it("CANDIDATE-U-FCR-008 許可外の src/ と tests/ の import は storage-direct-import (importer の path 付き)、interface の import は通る", async () => {
    const impl = await loadStorage();
    const result = impl.checkStorageImports?.({
      imports: [
        { from: "src/feature/x.ts", specifier: "src/state/file-store.ts" },
        { from: "tests/y.test.ts", specifier: "src/state/file-store.ts" },
        { from: "src/feature/x.ts", specifier: "src/state/state-store.ts" },
      ],
      config: CONFIG,
    });
    expect(result).toEqual([
      { rule: "storage-direct-import", subject: "src/feature/x.ts" },
      { rule: "storage-direct-import", subject: "tests/y.test.ts" },
    ]);
  });

  it("CANDIDATE-U-FCR-009 implementations が空の config は storage-config-empty で止まる", async () => {
    const impl = await loadStorage();
    const result = impl.checkStorageImports?.({
      imports: [{ from: "src/feature/x.ts", specifier: "src/state/file-store.ts" }],
      config: { ...CONFIG, implementations: [] },
    });
    expect(result).toEqual([{ rule: "storage-config-empty", subject: "config" }]);
  });
});
