import type { TreeEntry } from "./git-tree.ts";
import {
  blobsByOid,
  destinationOf,
  loadUrlPolicy,
  readMoveTable,
  selectResolution,
  sha256Hex,
  treeMap,
  treeOf,
} from "./independent-check-inputs.ts";
import {
  type AdmittedReport,
  CHECK8_REASONS,
  type Check8FailureReason,
  type Check8Result,
  type CheckPostMoveInput,
  type DecodedReport,
  type MoveEntry,
  type ReportOccurrence,
  type SelectedResolution,
} from "./independent-check-types.ts";
import { deriveMachineReadMarkdown } from "./independent-machine-read.ts";
import { expectedHeadOffsets } from "./independent-offset-map.ts";
import { pinnedEntryReportMatches } from "./independent-pinned-entry.ts";
import type { UrlPolicy } from "./independent-raw-scan.ts";
import { decodeReport } from "./independent-report-schema.ts";

export interface Check8Outcome {
  result: Check8Result;
  admitted?: AdmittedReport;
}

const NO_OP = ["prose_bare", "suffix_stable"];

const byBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

function digestRows(rows: readonly (readonly (string | number)[])[]): string {
  const lines = rows.map((r) => r.join("\t"));
  return sha256Hex(lines.length === 0 ? Buffer.alloc(0) : `${lines.join("\n")}\n`);
}

function sourceDigest(occurrences: readonly ReportOccurrence[]): string {
  const sorted = [...occurrences].sort((a, b) => byBytes(a.file, b.file) || a.offset - b.offset);
  return digestRows(sorted.map((o) => [o.file, o.blob, o.offset, o.end, o.text]));
}

function noOpDigest(occurrences: readonly ReportOccurrence[]): string {
  const sorted = [...occurrences].sort(
    (a, b) =>
      byBytes(a.file, b.file) ||
      a.offset - b.offset ||
      byBytes(a.head?.file ?? "", b.head?.file ?? "") ||
      (a.head?.offset ?? 0) - (b.head?.offset ?? 0),
  );
  return digestRows(
    sorted.map((o) => [
      o.file,
      o.blob,
      o.offset,
      o.end,
      o.text,
      o.head?.file ?? "",
      o.head?.blob ?? "",
      o.head?.offset ?? 0,
      o.head?.end ?? 0,
    ]),
  );
}

interface Trees {
  source: Map<string, TreeEntry>;
  head: Map<string, TreeEntry>;
  blobs: Map<string, Buffer>;
}

function sliceEquals(bytes: Buffer | undefined, offset: number, text: string): boolean {
  if (!bytes) return false;
  const want = Buffer.from(text, "utf8");
  return (
    bytes.subarray(offset, offset + want.length).equals(want) &&
    offset + want.length <= bytes.length
  );
}

function countAndDigest(d: DecodedReport, add: (r: Check8FailureReason) => void): void {
  for (const group of d.classes) {
    if (group.count !== group.occurrences.length) add("contract_occurrence_count_mismatch");
    const noOp = NO_OP.includes(group.name);
    const recomputed = noOp ? noOpDigest(group.occurrences) : sourceDigest(group.occurrences);
    if (recomputed !== group.digest) {
      add(noOp ? "no_op_head_digest_mismatch" : "contract_occurrence_digest_mismatch");
    }
  }
}

function sourceSpans(d: DecodedReport, trees: Trees, add: (r: Check8FailureReason) => void): void {
  for (const o of d.excludedPinned) {
    const entry = trees.source.get(o.file);
    if (
      !entry ||
      entry.oid !== o.blob ||
      o.end < o.offset ||
      !sliceEquals(trees.blobs.get(o.blob), o.offset, o.text) ||
      Buffer.byteLength(o.text, "utf8") !== o.end - o.offset
    )
      add("contract_source_span_mismatch");
  }
  for (const group of d.classes) {
    for (const o of group.occurrences) {
      const entry = trees.source.get(o.file);
      const length = Buffer.byteLength(o.text);
      const ok =
        entry?.oid === o.blob &&
        o.end === o.offset + length &&
        sliceEquals(trees.blobs.get(o.blob), o.offset, o.text);
      if (!ok) add("contract_source_span_mismatch");
    }
  }
}

function listConsistency(input: {
  report: DecodedReport;
  resolution: SelectedResolution;
  members: ReadonlySet<string>;
  add: (r: Check8FailureReason) => void;
}): void {
  const { report: d, resolution, members, add } = input;
  for (const group of d.classes) {
    if (group.name === "prose_bare" && group.occurrences.some((o) => members.has(o.file))) {
      add("prose_bare_member_in_M");
    }
  }
  const resolved = resolution.rows;
  for (const group of d.classes) {
    for (const o of group.occurrences) {
      const hit = resolved.some(
        (r) =>
          r.file === o.file && r.offset < o.end && r.offset + Buffer.byteLength(r.text) > o.offset,
      );
      if (hit) add("resolved_occurrence_in_contract_list");
    }
  }
}

function headSpan(input: {
  occurrence: ReportOccurrence;
  moves: readonly MoveEntry[];
  trees: Trees;
  add: (r: Check8FailureReason) => void;
}): void {
  const { occurrence: o, moves, trees, add } = input;
  const head = o.head;
  if (!head) return;
  if (head.file !== destinationOf(o.file, moves)) add("no_op_head_file_mismatch");
  const entry = trees.head.get(head.file);
  const bytes = entry ? trees.blobs.get(entry.oid) : undefined;
  const length = Buffer.byteLength(o.text);
  const ok =
    entry?.oid === head.blob &&
    head.end === head.offset + length &&
    sliceEquals(bytes, head.offset, o.text);
  if (!ok) add("no_op_head_span_bytes_mismatch");
}

function oneToOne(noOps: readonly ReportOccurrence[]): boolean {
  const ordered = [...noOps].sort((a, b) => byBytes(a.file, b.file) || a.offset - b.offset);
  let previous: ReportOccurrence | undefined;
  for (const o of ordered) {
    if (previous && previous.file === o.file) {
      if (previous.offset === o.offset) return false;
      const prevHead = previous.head;
      const head = o.head;
      if (prevHead && head && head.offset < prevHead.end) return false;
    }
    previous = o;
  }
  return true;
}

/** 各 no-op の HEAD offset が、source と HEAD の並行走査で導いた値と一致すること (§9 検査 8 (vi-c))。 */
function mappingProven(input: {
  noOps: readonly ReportOccurrence[];
  moves: readonly MoveEntry[];
  trees: Trees;
  resolution: SelectedResolution;
  urls: UrlPolicy;
}): boolean {
  const { noOps, moves, trees, resolution, urls } = input;
  const files = [...new Set(noOps.map((o) => o.file))];
  for (const file of files) {
    const source = trees.blobs.get(trees.source.get(file)?.oid ?? "");
    const head = trees.blobs.get(trees.head.get(destinationOf(file, moves))?.oid ?? "");
    const entries = noOps.filter((o) => o.file === file);
    if (!source || !head) return false;
    const rows = resolution.rows.filter((r) => r.file === file);
    const expected = expectedHeadOffsets({
      sourceFile: file,
      sourcePaths: new Set(trees.source.keys()),
      source,
      head,
      moves,
      rows,
      noOps: entries,
      urls,
    });
    if (!expected || entries.some((o) => expected.get(o.offset) !== o.head?.offset)) return false;
  }
  return true;
}

function noOpChecks(input: {
  report: DecodedReport;
  moves: readonly MoveEntry[];
  trees: Trees;
  resolution: SelectedResolution;
  urls: UrlPolicy;
  add: (r: Check8FailureReason) => void;
}): ReportOccurrence[] {
  const { report: d, moves, trees, resolution, urls, add } = input;
  const noOps: ReportOccurrence[] = [];
  for (const group of d.classes.filter((g) => NO_OP.includes(g.name))) {
    for (const o of group.occurrences) {
      noOps.push(o);
      if (!NO_OP.includes(o.head?.klass ?? "") || o.head?.klass !== group.name) {
        add("no_op_class_invalid");
      }
      headSpan({ occurrence: o, moves, trees, add });
    }
  }
  if (!oneToOne(noOps) || !mappingProven({ noOps, moves, trees, resolution, urls })) {
    add("no_op_head_mapping_not_one_to_one");
  }
  return noOps;
}

function loadTrees(args: {
  report: DecodedReport;
  input: CheckPostMoveInput;
  dir: string;
  moves: readonly MoveEntry[];
}): Trees | null {
  const { report: d, input, dir, moves } = args;
  const source = treeMap(dir, input.effectiveTree ?? input.baseCommit);
  const head = treeMap(dir, input.head);
  if (!source || !head) return null;
  const oids: string[] = [];
  for (const group of d.classes) {
    for (const o of group.occurrences) {
      const sourceEntry = source.get(o.file);
      const headEntry = head.get(destinationOf(o.file, moves));
      if (sourceEntry) oids.push(sourceEntry.oid);
      if (headEntry) oids.push(headEntry.oid);
      const claimed = o.head ? head.get(o.head.file) : undefined;
      if (claimed) oids.push(claimed.oid);
    }
  }
  for (const o of d.excludedPinned) {
    const sourceEntry = source.get(o.file);
    if (sourceEntry) oids.push(sourceEntry.oid);
  }
  const pinEntry = source.get("src/github/design-protection.ts");
  if (pinEntry) oids.push(pinEntry.oid);
  return { source, head, blobs: blobsByOid(dir, oids) };
}

function identityOk(args: {
  report: DecodedReport;
  input: CheckPostMoveInput;
  dir: string;
  resolution: SelectedResolution | null;
}): boolean {
  const { report: d, input, dir, resolution } = args;
  const headTree = treeOf(dir, input.head);
  const effectiveOk =
    d.effectiveTree === input.effectiveTree &&
    (d.effectiveTree === undefined) === (input.effectiveTree === undefined);
  const resolutionOk =
    d.resolution.status === "blocked" ||
    (resolution !== null &&
      d.resolution.status === resolution.status &&
      d.resolution.path === resolution.path &&
      d.resolution.sha256 === resolution.sha256);
  return (
    d.baseCommit === input.baseCommit &&
    d.moveTablePath === input.moveTable.path &&
    d.moveTableSha256 === input.moveTable.sha256 &&
    d.codemodCommit === input.codemodCommit &&
    headTree !== null &&
    d.treeOid === headTree &&
    effectiveOk &&
    resolutionOk
  );
}

function finish(found: Set<Check8FailureReason>, admitted?: AdmittedReport): Check8Outcome {
  const reasons = CHECK8_REASONS.filter((r) => found.has(r));
  if (reasons.length > 0) return { result: { status: "fail", reasons } };
  return { result: { status: "pass", reasons: [] }, ...(admitted ? { admitted } : {}) };
}

/** 検査 8: 報告の schema・identity・契約分類・no-op 座標を、Git object に照らして検証する。 */
export function verifyReport(input: CheckPostMoveInput, dir: string): Check8Outcome {
  const d = decodeReport(input.reportData);
  const found = new Set<Check8FailureReason>();
  if (!d) return finish(found.add("report_unreadable"));
  const add = (r: Check8FailureReason) => void found.add(r);
  if (d.resolution.status === "blocked" || d.stopCount > 0 || d.unclassifiedCount > 0) {
    add("report_data_invalid");
  }
  const moves = readMoveTable(dir, input);
  const resolution = moves
    ? selectResolution(dir, input.codemodCommit, input.moveTable.sha256)
    : null;
  if (!identityOk({ report: d, input, dir, resolution })) add("report_input_identity_mismatch");
  const trees = moves && resolution ? loadTrees({ report: d, input, dir, moves }) : null;
  if (!moves || !resolution || !trees) return finish(found.add("report_input_identity_mismatch"));
  const pinEntry = trees.source.get("src/github/design-protection.ts");
  const pinBytes = pinEntry ? trees.blobs.get(pinEntry.oid) : undefined;
  if (pinEntry && !pinBytes) add("report_data_invalid");
  if (
    pinEntry &&
    pinBytes &&
    !pinnedEntryReportMatches({
      sourceEntry: pinEntry,
      sourceBytes: pinBytes,
      moves,
      reportPins: d.excludedPinned,
    })
  )
    add("report_data_invalid");
  countAndDigest(d, add);
  sourceSpans(d, trees, add);
  // M は報告の一覧を信用せず T0' から独立に導く。報告の一覧が導出と違えば不正。
  const members = deriveMachineReadMarkdown(dir, trees.source);
  const ordered = [...members].sort(byBytes);
  const sameList = d.mPaths.length === ordered.length && ordered.every((p, i) => d.mPaths[i] === p);
  const digest = sha256Hex(ordered.length === 0 ? Buffer.alloc(0) : `${ordered.join("\n")}\n`);
  if (!sameList || d.mDigest !== digest) add("report_data_invalid");
  listConsistency({ report: d, resolution, members, add });
  const urls = loadUrlPolicy(dir);
  const noOps = noOpChecks({ report: d, moves, trees, resolution, urls, add });
  return finish(found, {
    moves,
    noOps,
    mPaths: [...members],
    resolution,
    urls,
    reportPins: d.excludedPinned,
  });
}
