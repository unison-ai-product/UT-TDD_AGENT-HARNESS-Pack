import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  type ResolutionHit,
  validateResolutions,
} from "../src/restructure/reference-resolution.ts";
import type { ResolutionTableBlob } from "../src/restructure/resolution-selection.ts";
import { selectResolutionTable } from "../src/restructure/resolution-selection.ts";

const moveTableSha256 = "a".repeat(64);
const blob = Buffer.from("layout: dev/docs/design/harness/L6-function-design\n", "utf8");
const blobOid = "b".repeat(40);
const target: ResolutionHit = {
  file: "docs/structure.md",
  blob: blobOid,
  offset: Buffer.byteLength("layout: "),
  end: Buffer.byteLength("layout: dev/docs/design/harness/L6-function-design"),
  kind: "tail_distinctive",
  text: "dev/docs/design/harness/L6-function-design",
};

function sidecar(
  resolutions: readonly Record<string, unknown>[],
  supersedes: string | null = null,
  tableHash = moveTableSha256,
): Buffer {
  return Buffer.from(
    `${JSON.stringify({ schema_version: 1, move_table_sha256: tableHash, supersedes, resolutions }, null, 2)}\n`,
    "utf8",
  );
}

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const value = {
    file: target.file,
    blob: target.blob,
    offset: target.offset,
    text: "dev/docs/design/harness/L6-function-design",
    action: "replace",
    replacement: "product/engine/L6-function-design",
    ...overrides,
  };
  if (value.action === "keep") {
    const { replacement: _replacement, ...withoutReplacement } = value;
    return withoutReplacement;
  }
  return value;
}

function input(tables: readonly ResolutionTableBlob[], hits: readonly ResolutionHit[] = [target]) {
  return {
    moveTableSha256,
    tables,
    hits,
    baseFileBlobs: new Map(hits.map((hit) => [hit.file, hit.blob])),
    baseBlobs: new Map([[blobOid, blob]]),
  };
}

function table(path: string, bytes: Buffer): ResolutionTableBlob {
  return {
    path: path.startsWith("docs/governance/candidates/v4-roadmap/migration/")
      ? path
      : `docs/governance/candidates/v4-roadmap/migration/issue2237-move-resolutions-${path}.json`,
    bytes,
  };
}

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("frozen codemod resolution sidecars", () => {
  it("selects the only matching sidecar and binds its digest and hit", () => {
    const bytes = sidecar([entry()]);
    expect(
      validateResolutions(
        input([
          table(
            "docs/governance/candidates/v4-roadmap/migration/issue2237-move-resolutions-rehearsal.json",
            bytes,
          ),
        ]),
      ),
    ).toEqual({
      ok: true,
      tablePath:
        "docs/governance/candidates/v4-roadmap/migration/issue2237-move-resolutions-rehearsal.json",
      sha256: digest(bytes),
      entries: [
        expect.objectContaining({ file: target.file, offset: target.offset, action: "replace" }),
      ],
      unresolvedHits: [],
    });
  });

  it("treats no matching sidecar as an empty resolution set", () => {
    const bytes = sidecar([], null, "c".repeat(64));
    expect(
      validateResolutions(
        input(
          [
            table(
              "docs/governance/candidates/v4-roadmap/migration/issue2237-move-resolutions-other.json",
              bytes,
            ),
          ],
          [],
        ),
      ),
    ).toEqual({
      ok: true,
      tablePath: null,
      sha256: null,
      entries: [],
      unresolvedHits: [],
    });
  });

  it("returns unresolved stopping hits for the caller to report as a content stop", () => {
    expect(validateResolutions(input([]))).toEqual({
      ok: true,
      tablePath: null,
      sha256: null,
      entries: [],
      unresolvedHits: [target],
    });
  });

  it("accepts a preselected table so report and validation share one sidecar selection", () => {
    const bytes = sidecar([entry()]);
    const tableBlob = table("preselected", bytes);
    const selection = selectResolutionTable({ moveTableSha256, tables: [tableBlob] });
    expect(selection.ok).toBe(true);
    if (!selection.ok) throw new Error("expected a selected resolution table");
    expect(
      validateResolutions({
        ...input([], [target]),
        selection,
      }),
    ).toMatchObject({
      ok: true,
      tablePath: tableBlob.path,
      sha256: digest(bytes),
      unresolvedHits: [],
    });
  });

  it("accepts an explicit keep for path references used by consumers", () => {
    const pathHit = { ...target, kind: "path" };
    const bytes = sidecar([entry({ action: "keep" })]);
    expect(validateResolutions(input([table("keep", bytes)], [pathHit]))).toMatchObject({
      ok: true,
      entries: [expect.objectContaining({ action: "keep" })],
    });
  });

  it("selects the latest sidecar in one supersedes chain without rewriting the old version", () => {
    const oldBytes = sidecar([entry({ replacement: "old/path" })]);
    const nextBytes = sidecar([entry({ replacement: "new/path" })], digest(oldBytes));
    const result = validateResolutions(
      input([
        table(
          "docs/governance/candidates/v4-roadmap/migration/issue2237-move-resolutions-r1.json",
          oldBytes,
        ),
        table(
          "docs/governance/candidates/v4-roadmap/migration/issue2237-move-resolutions-r2.json",
          nextBytes,
        ),
      ]),
    );
    expect(result).toMatchObject({ ok: true, sha256: digest(nextBytes) });
    if (!result.ok) throw new Error("expected a valid latest sidecar");
    expect(result.entries).toEqual([expect.objectContaining({ replacement: "new/path" })]);
  });

  const chainCases: Array<[string, string]> = [
    ["forked revision chain", "resolution_ambiguous"],
    ["missing superseded revision", "resolution_supersedes_invalid"],
  ];

  it.each(chainCases)("fails closed for %s", (scenario, reason) => {
    const oldBytes = sidecar([entry()]);
    const oldDigest = digest(oldBytes);
    const tables =
      scenario === "forked revision chain"
        ? [
            table("r1", oldBytes),
            table("r2a", sidecar([entry()], oldDigest)),
            table("r2b", sidecar([entry({ replacement: "other" })], oldDigest)),
          ]
        : [table("r2", sidecar([entry()], "d".repeat(64)))];
    expect(validateResolutions(input(tables))).toEqual({ ok: false, reason });
  });

  const invalidEntryCases: Array<[string, Record<string, unknown>, string]> = [
    ["stale blob id", { blob: "c".repeat(40) }, "resolution_stale"],
    ["stale text", { text: "different text" }, "resolution_stale"],
    ["unnecessary excluded hit", { action: "keep" }, "resolution_not_needed"],
  ];

  it.each(invalidEntryCases)("rejects %s", (_scenario, override, reason) => {
    const changed = override.action ? { ...target, kind: "excluded_pinned" } : target;
    const bytes = sidecar([entry(override)]);
    expect(validateResolutions(input([table("r", bytes)], [changed]))).toEqual({
      ok: false,
      reason,
    });
  });

  it("rejects unsorted, duplicate, and overlapping entries as a whole-table error", () => {
    const early = { ...target, file: "a.md" };
    const late = { ...target, file: "z.md" };
    const unsorted = sidecar([entry({ file: late.file }), entry({ file: early.file })]);
    expect(validateResolutions(input([table("unsorted", unsorted)], [early, late]))).toEqual({
      ok: false,
      reason: "resolution_malformed",
    });

    const duplicate = sidecar([entry(), entry()]);
    expect(validateResolutions(input([table("duplicate", duplicate)]))).toEqual({
      ok: false,
      reason: "resolution_malformed",
    });

    const second: ResolutionHit = { ...target, offset: target.offset + 1, end: target.end + 1 };
    const bytes = sidecar([
      entry(),
      entry({ offset: second.offset, text: "ocs/design/harness/L6-function-design" }),
    ]);
    expect(validateResolutions(input([table("r", bytes)], [target, second]))).toEqual({
      ok: false,
      reason: "resolution_malformed",
    });
  });

  it("rejects byte-valid entries that do not exactly match a classified hit", () => {
    const offset = target.offset + 1;
    const text = target.text.slice(1);
    const bytes = sidecar([entry({ offset, text })]);
    expect(validateResolutions(input([table("unclassified", bytes)]))).toEqual({
      ok: false,
      reason: "resolution_not_needed",
    });
  });
});
