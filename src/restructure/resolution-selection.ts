import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";

export interface ResolutionSelectionEntry {
  file: string;
  blob: string;
  offset: number;
  text: string;
  action: "keep" | "replace";
  replacement?: string;
}

export interface ResolutionTableBlob {
  path: string;
  bytes: Buffer;
}

export interface SelectedResolutionTable {
  path: string;
  sha256: string;
  moveTableSha256: string;
  supersedes: string | null;
  entries: readonly ResolutionSelectionEntry[];
}

export type ResolutionSelection =
  | { ok: true; table: SelectedResolutionTable | null }
  | {
      ok: false;
      reason: "resolution_malformed" | "resolution_ambiguous" | "resolution_supersedes_invalid";
    };

export type ResolutionSelectionFailure = Extract<ResolutionSelection, { ok: false }>;

export interface ResolutionSelectionInput {
  moveTableSha256: string;
  tables: readonly ResolutionTableBlob[];
}

type ParsedTable = SelectedResolutionTable;

const SIDE_CAR_PATH =
  /^docs\/governance\/candidates\/v4-roadmap\/migration\/issue\d+-move-resolutions-[A-Za-z0-9._-]+\.json$/;
const SHA256 = /^[0-9a-f]{64}$/;
const OID = /^[0-9a-f]{40}$/;

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const sorted = [...expected].sort();
  return actual.length === sorted.length && actual.every((key, index) => key === sorted[index]);
}

function parseTable(blob: ResolutionTableBlob): ParsedTable | ResolutionSelectionFailure {
  let value: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(blob.bytes);
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: "resolution_malformed" };
  }
  const record = asObject(value);
  if (
    !record ||
    !hasExactKeys(record, ["schema_version", "move_table_sha256", "supersedes", "resolutions"]) ||
    record.schema_version !== 1 ||
    typeof record.move_table_sha256 !== "string" ||
    !SHA256.test(record.move_table_sha256) ||
    !(
      record.supersedes === null ||
      (typeof record.supersedes === "string" && SHA256.test(record.supersedes))
    ) ||
    !Array.isArray(record.resolutions)
  ) {
    return { ok: false, reason: "resolution_malformed" };
  }
  const entries: ResolutionSelectionEntry[] = [];
  for (const rawEntry of record.resolutions) {
    const entry = asObject(rawEntry);
    if (!entry) return { ok: false, reason: "resolution_malformed" };
    const replace = entry.action === "replace";
    if (
      !hasExactKeys(
        entry,
        replace
          ? ["file", "blob", "offset", "text", "action", "replacement"]
          : ["file", "blob", "offset", "text", "action"],
      ) ||
      typeof entry.file !== "string" ||
      typeof entry.blob !== "string" ||
      !OID.test(entry.blob) ||
      typeof entry.offset !== "number" ||
      !Number.isSafeInteger(entry.offset) ||
      entry.offset < 0 ||
      typeof entry.text !== "string" ||
      (entry.action !== "keep" && entry.action !== "replace") ||
      (replace && typeof entry.replacement !== "string")
    ) {
      return { ok: false, reason: "resolution_malformed" };
    }
    entries.push({
      file: entry.file,
      blob: entry.blob,
      offset: entry.offset,
      text: entry.text,
      action: entry.action,
      ...(replace ? { replacement: entry.replacement as string } : {}),
    });
  }
  let previous: ResolutionSelectionEntry | undefined;
  let previousEnd = -1;
  for (const entry of entries) {
    if (
      previous &&
      (Buffer.compare(Buffer.from(previous.file, "utf8"), Buffer.from(entry.file, "utf8")) > 0 ||
        (previous.file === entry.file && previous.offset >= entry.offset))
    ) {
      return { ok: false, reason: "resolution_malformed" };
    }
    if (previous?.file === entry.file && entry.offset < previousEnd) {
      return { ok: false, reason: "resolution_malformed" };
    }
    previous = entry;
    previousEnd = entry.offset + Buffer.byteLength(entry.text, "utf8");
  }
  return {
    path: blob.path,
    sha256: createHash("sha256").update(blob.bytes).digest("hex"),
    moveTableSha256: record.move_table_sha256,
    supersedes: record.supersedes as string | null,
    entries,
  };
}
/** Select the unique active sidecar from frozen Git-tree blobs. */
export function selectResolutionTable(input: ResolutionSelectionInput): ResolutionSelection {
  if (!SHA256.test(input.moveTableSha256)) return { ok: false, reason: "resolution_malformed" };
  const matching: ParsedTable[] = [];
  for (const blob of input.tables) {
    if (!SIDE_CAR_PATH.test(blob.path)) continue;
    const parsed = parseTable(blob);
    if ("ok" in parsed) return parsed;
    if (parsed.moveTableSha256 === input.moveTableSha256) matching.push(parsed);
  }
  if (matching.length === 0) return { ok: true, table: null };

  const digests = new Set(matching.map((table) => table.sha256));
  const superseded = new Set<string>();
  for (const table of matching) {
    if (table.supersedes === null) continue;
    if (!digests.has(table.supersedes)) {
      return { ok: false, reason: "resolution_supersedes_invalid" };
    }
    superseded.add(table.supersedes);
  }
  const heads = matching.filter((table) => !superseded.has(table.sha256));
  if (heads.length !== 1) return { ok: false, reason: "resolution_ambiguous" };
  const selected = heads[0];
  return selected ? { ok: true, table: selected } : { ok: false, reason: "resolution_ambiguous" };
}
