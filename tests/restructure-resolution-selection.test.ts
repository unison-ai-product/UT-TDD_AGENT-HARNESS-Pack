import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  type ResolutionTableBlob,
  selectResolutionTable,
} from "../src/restructure/resolution-selection.ts";

const moveTableSha256 = "a".repeat(64);

function sidecar(supersedes: string | null = null, tableSha256 = moveTableSha256): Buffer {
  return Buffer.from(
    `${JSON.stringify({ schema_version: 1, move_table_sha256: tableSha256, supersedes, resolutions: [] }, null, 2)}\n`,
    "utf8",
  );
}

function table(name: string, bytes: Buffer): ResolutionTableBlob {
  return {
    path: `docs/governance/candidates/v4-roadmap/migration/issue2237-move-resolutions-${name}.json`,
    bytes,
  };
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("resolution sidecar selection", () => {
  it("selects the unique matching sidecar and returns its content digest", () => {
    const bytes = sidecar();
    expect(selectResolutionTable({ moveTableSha256, tables: [table("r1", bytes)] })).toEqual({
      ok: true,
      table: {
        path: table("r1", bytes).path,
        sha256: sha256(bytes),
        moveTableSha256,
        supersedes: null,
        entries: [],
      },
    });
  });

  it("returns an empty selection when no sidecar matches the move table digest", () => {
    expect(
      selectResolutionTable({
        moveTableSha256,
        tables: [table("other", sidecar(null, "b".repeat(64)))],
      }),
    ).toEqual({ ok: true, table: null });
  });

  it("selects the sole head of a supersedes chain", () => {
    const oldBytes = sidecar();
    const newBytes = sidecar(sha256(oldBytes));
    const result = selectResolutionTable({
      moveTableSha256,
      tables: [table("r1", oldBytes), table("r2", newBytes)],
    });
    expect(result).toMatchObject({
      ok: true,
      table: { path: table("r2", newBytes).path, sha256: sha256(newBytes) },
    });
  });

  it("rejects a forked or disconnected revision chain", () => {
    const root = sidecar();
    const rootDigest = sha256(root);
    const fork = selectResolutionTable({
      moveTableSha256,
      tables: [
        table("r1", root),
        table("r2a", sidecar(rootDigest)),
        table("r2b", sidecar(rootDigest)),
      ],
    });
    expect(fork).toEqual({ ok: false, reason: "resolution_ambiguous" });

    expect(
      selectResolutionTable({
        moveTableSha256,
        tables: [table("r2", sidecar("c".repeat(64)))],
      }),
    ).toEqual({ ok: false, reason: "resolution_supersedes_invalid" });
  });

  it.each([
    ["malformed JSON", Buffer.from("{", "utf8")],
    ["invalid UTF-8", Buffer.from([0xff])],
  ])("fails closed on %s", (_case, bytes) => {
    expect(selectResolutionTable({ moveTableSha256, tables: [table("broken", bytes)] })).toEqual({
      ok: false,
      reason: "resolution_malformed",
    });
  });

  it("rejects malformed matching-name sidecars before checking their move-table digest", () => {
    const bytes = Buffer.from(
      JSON.stringify({
        schema_version: 2,
        move_table_sha256: "b".repeat(64),
        supersedes: null,
        resolutions: [],
      }),
      "utf8",
    );
    expect(selectResolutionTable({ moveTableSha256, tables: [table("other", bytes)] })).toEqual({
      ok: false,
      reason: "resolution_malformed",
    });
  });
});
