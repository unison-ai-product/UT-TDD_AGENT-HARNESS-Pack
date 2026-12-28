import type {
  DecodedReport,
  ReportContractClass,
  ReportOccurrence,
} from "./independent-check-types.ts";

type Obj = Record<string, unknown>;

const OID = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const NO_OP_CLASSES = ["prose_bare", "suffix_stable"];
const CLASS_KEYS: Record<string, string[]> = {
  join_anchored: ["rewritten_count", "pending_count"],
  literal_anchored: ["rewritten_count"],
  suffix_stable: ["upper_bound", "kept", "excluded_counts"],
  prose_bare: [],
};
const EXCLUDED_KEYS = ["out_of_scope_context", "e1", "e3", "e5", "basename_changed"];
const TOP_REQUIRED = [
  "report_kind",
  "base_commit",
  "move_table_path",
  "move_table_sha256",
  "codemod_commit",
  "resolution_table",
  "counts",
  "hits",
  "tail_generic",
  "excluded",
  "unclassified_count",
  "unclassified",
  "stop_reasons",
  "stopped",
  "contract_classes",
  "machine_read_md",
  "path_demoted",
  "moved_file_count",
  "rewritten_file_count",
];
const SOURCE_KEYS = ["file", "blob", "offset", "end", "text"];
const HEAD_KEYS = ["head_file", "head_blob", "head_offset", "head_end", "class"];
const HIT_KEYS = [...SOURCE_KEYS, "replacement", "kind", "from"];

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isOid = (v: unknown): v is string => isStr(v) && OID.test(v);
const isSha = (v: unknown): v is string => isStr(v) && SHA256.test(v);
const keysOk = (o: Obj, required: readonly string[], optional: readonly string[] = []): boolean =>
  required.every((k) => Object.hasOwn(o, k)) &&
  Object.keys(o).every((k) => required.includes(k) || optional.includes(k));
const intMap = (v: unknown): boolean => isObj(v) && Object.values(v).every(isInt);

function sourceOk(o: Obj): boolean {
  return isStr(o.file) && isOid(o.blob) && isInt(o.offset) && isInt(o.end) && isStr(o.text);
}

function decodeOccurrence(v: unknown, noOp: boolean): ReportOccurrence | null {
  if (!isObj(v) || !keysOk(v, noOp ? [...SOURCE_KEYS, ...HEAD_KEYS] : SOURCE_KEYS)) return null;
  if (!sourceOk(v)) return null;
  const base = {
    file: v.file as string,
    blob: v.blob as string,
    offset: v.offset as number,
    end: v.end as number,
    text: v.text as string,
  };
  if (!noOp) return base;
  const headOk =
    isStr(v.head_file) &&
    isOid(v.head_blob) &&
    isInt(v.head_offset) &&
    isInt(v.head_end) &&
    isStr(v.class);
  if (!headOk) return null;
  return {
    ...base,
    head: {
      file: v.head_file as string,
      blob: v.head_blob as string,
      offset: v.head_offset as number,
      end: v.head_end as number,
      klass: v.class as string,
    },
  };
}

function classShapeOk(name: string, group: Obj): boolean {
  const extra = CLASS_KEYS[name] ?? [];
  if (!keysOk(group, ["count", "digest", "occurrences", ...extra])) return false;
  if (!extra.every((k) => (k === "excluded_counts" ? true : isInt(group[k])))) return false;
  if (name !== "suffix_stable") return true;
  const counts = group.excluded_counts;
  return (
    isObj(counts) && keysOk(counts, EXCLUDED_KEYS) && EXCLUDED_KEYS.every((k) => isInt(counts[k]))
  );
}

function decodeClasses(v: unknown): ReportContractClass[] | null {
  if (!isObj(v) || !keysOk(v, Object.keys(CLASS_KEYS))) return null;
  const classes: ReportContractClass[] = [];
  for (const name of Object.keys(CLASS_KEYS)) {
    const group = v[name];
    if (!isObj(group) || !classShapeOk(name, group)) return null;
    if (!isInt(group.count) || !isSha(group.digest) || !Array.isArray(group.occurrences))
      return null;
    const occurrences: ReportOccurrence[] = [];
    for (const raw of group.occurrences) {
      const occurrence = decodeOccurrence(raw, NO_OP_CLASSES.includes(name));
      if (!occurrence) return null;
      occurrences.push(occurrence);
    }
    classes.push({ name, count: group.count, digest: group.digest, occurrences });
  }
  return classes;
}

function hitListOk(v: unknown, extra: readonly string[] = []): boolean {
  return (
    Array.isArray(v) &&
    v.every(
      (h) =>
        isObj(h) &&
        keysOk(h, [...HIT_KEYS, ...extra], ["resolvedPath"]) &&
        sourceOk(h) &&
        isStr(h.replacement) &&
        isStr(h.kind) &&
        isStr(h.from) &&
        (extra.length === 0 || isStr(h.pending_reason)),
    )
  );
}

function stopListOk(v: unknown, listKey: string): boolean {
  return (
    Array.isArray(v) &&
    v.every(
      (s) =>
        isObj(s) &&
        keysOk(s, ["reason"], [listKey, "paths"]) &&
        isStr(s.reason) &&
        (s[listKey] === undefined || Array.isArray(s[listKey])) &&
        (s.paths === undefined || (Array.isArray(s.paths) && s.paths.every(isStr))),
    )
  );
}

function resolutionOk(v: unknown): v is Obj {
  if (!isObj(v) || !keysOk(v, ["status", "path", "sha256"], ["reason"])) return false;
  if (!isStr(v.status) || !isStr(v.path) || !isStr(v.sha256)) return false;
  if (!["selected", "empty", "blocked"].includes(v.status)) return false;
  return v.reason === undefined || (v.status === "blocked" && isStr(v.reason));
}

function otherFieldsOk(r: Obj): boolean {
  const machine = r.machine_read_md;
  return (
    isObj(r.counts) &&
    intMap(r.counts) &&
    intMap(r.path_demoted) &&
    isInt(r.moved_file_count) &&
    isInt(r.rewritten_file_count) &&
    isInt(r.unclassified_count) &&
    isObj(machine) &&
    keysOk(machine, ["paths", "sha256"]) &&
    Array.isArray(machine.paths) &&
    machine.paths.every(isStr) &&
    isSha(machine.sha256)
  );
}

function listsOk(r: Obj): boolean {
  return (
    hitListOk(r.hits) &&
    hitListOk(r.tail_generic) &&
    hitListOk(r.excluded) &&
    hitListOk(r.unclassified, ["pending_reason"]) &&
    stopListOk(r.stop_reasons, "occurrences") &&
    stopListOk(r.stopped, "hits")
  );
}

/** §8 の schema の decode。必須 key の欠落・未知 key・型違反は null (`report_unreadable`)。 */
export function decodeReport(data: unknown): DecodedReport | null {
  if (!isObj(data) || !keysOk(data, TOP_REQUIRED, ["effective_tree", "tree_oid"])) return null;
  if (data.report_kind !== "restructure-codemod") return null;
  if (!isOid(data.base_commit) || !isStr(data.move_table_path) || !isSha(data.move_table_sha256)) {
    return null;
  }
  if (!isOid(data.codemod_commit) || !resolutionOk(data.resolution_table)) return null;
  if (data.effective_tree !== undefined && !isOid(data.effective_tree)) return null;
  if (data.tree_oid !== undefined && !isOid(data.tree_oid)) return null;
  if (!otherFieldsOk(data) || !listsOk(data)) return null;
  const classes = decodeClasses(data.contract_classes);
  if (!classes) return null;
  const resolution = data.resolution_table as Obj;
  const machine = data.machine_read_md as Obj;
  const excludedPinned = (data.excluded as Obj[])
    .filter((hit) => hit.kind === "excluded_pinned")
    .map((hit) => ({
      file: hit.file as string,
      blob: hit.blob as string,
      offset: hit.offset as number,
      end: hit.end as number,
      text: hit.text as string,
      kind: hit.kind as string,
      replacement: hit.replacement as string,
    }));
  return {
    baseCommit: data.base_commit,
    moveTablePath: data.move_table_path,
    moveTableSha256: data.move_table_sha256,
    codemodCommit: data.codemod_commit,
    effectiveTree: data.effective_tree as string | undefined,
    treeOid: data.tree_oid as string | undefined,
    resolution: {
      status: resolution.status as string,
      path: resolution.path as string,
      sha256: resolution.sha256 as string,
    },
    stopCount: (data.stop_reasons as unknown[]).length + (data.stopped as unknown[]).length,
    unclassifiedCount: data.unclassified_count as number,
    classes,
    mPaths: machine.paths as string[],
    mDigest: machine.sha256 as string,
    excludedPinned,
  };
}
