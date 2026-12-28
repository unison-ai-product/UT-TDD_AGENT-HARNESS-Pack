import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";
import {
  aggregateContractReport,
  type ContractClassObservation,
  type ContractReportAggregation,
  type SuffixExclusionReason,
} from "./contract-report-aggregation.ts";
import type { TreeEntry } from "./git-tree.ts";
import { isMachineReadSourcePath, machineReadMarkdownPaths } from "./machine-read-markdown.ts";
import { occurrenceKey } from "./occurrence-key.ts";
import type { Candidate } from "./reference-candidates.ts";
import type { GitTreeEntry } from "./reference-commit.ts";
// 分類器 (marked / typescript を読む) は型だけを参照し、実体は呼び出し側が注入する。
import type {
  ContractClassification,
  ContractOccurrenceInput,
} from "./reference-contract-classification.ts";
import {
  mapMovedPath,
  type PlannedRewrite,
  type RewriteInputHit,
  type RewriteMove,
} from "./reference-rewrite.ts";
import type { ReferenceKind } from "./reference-scan.ts";
import type { TreePlanEntry } from "./reference-tree-plan.ts";

export type ContractNoOpClass = "prose_bare" | "suffix_stable";
export type ContractOccurrenceClassifier = (
  input: ContractOccurrenceInput,
) => ContractClassification;

export interface ContractTreeInput {
  readonly moves: readonly RewriteMove[];
  readonly baseEntries: readonly GitTreeEntry[];
  readonly baseBlobs: ReadonlyMap<string, Buffer>;
  readonly classify?: ContractOccurrenceClassifier;
}

export interface ContractCandidateClassification {
  /** no-op に分類した出現 (occurrence key -> 分類)。報告に記録できたものだけが停止を免除される。 */
  readonly noOps: ReadonlyMap<string, ContractNoOpClass>;
  /** 契約分類に入らなかった出現の理由 (occurrence key -> pending_reason)。 */
  readonly pendingReasons: ReadonlyMap<string, string>;
}

export interface MachineReadReport {
  readonly paths: readonly string[];
  readonly sha256: string;
}

const NO_OP_CANDIDATE_KINDS = new Set(["ambiguous", "tail_distinctive"]);

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function treeFiles(input: ContractTreeInput): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  for (const entry of input.baseEntries) {
    if (entry.mode === "160000" || entry.mode === "120000") continue;
    const blob = input.baseBlobs.get(entry.oid);
    if (blob) files.set(entry.path, blob);
  }
  return files;
}

/** 報告の `machine_read_md` (分類書 §1 の M、path bytes 順、各 path + LF の SHA-256)。 */
export function machineReadReport(input: ContractTreeInput): MachineReadReport {
  assertMachineReadSources(input);
  const treePaths = new Set(
    input.baseEntries.filter((entry) => entry.mode !== "160000").map((entry) => entry.path),
  );
  const paths = [...machineReadMarkdownPaths(treeFiles(input), treePaths)].sort(compareUtf8);
  const body = paths.length === 0 ? Buffer.alloc(0) : `${paths.join("\n")}\n`;
  return { paths, sha256: createHash("sha256").update(body).digest("hex") };
}

/**
 * M2 の導出に要る blob が欠けた入力では M を確定できない。報告の machine_read_md も分類も
 * 作れないので、黙って免除を外すのでなく明示の error で止める (報告も commit も作らない)。
 */
function assertMachineReadSources(input: ContractTreeInput): void {
  const missing = input.baseEntries
    .filter(
      (entry) =>
        isMachineReadSourcePath(entry.path) &&
        entry.mode !== "160000" &&
        entry.mode !== "120000" &&
        !input.baseBlobs.has(entry.oid),
    )
    .map((entry) => entry.path);
  if (missing.length > 0)
    throw new Error(`machine-read md sources (M2) are not loaded: ${missing.join(", ")}`);
}

function classifierCandidate(
  hit: RewriteInputHit,
  move: RewriteMove,
  sourceBytes: Buffer,
): { candidate: Candidate; lineOffset: number; line: string } | undefined {
  if (
    !Number.isSafeInteger(hit.offset) ||
    !Number.isSafeInteger(hit.end) ||
    hit.offset < 0 ||
    hit.end > sourceBytes.length ||
    hit.offset >= hit.end
  )
    return undefined;
  const previousNewline = hit.offset === 0 ? -1 : sourceBytes.lastIndexOf(10, hit.offset - 1);
  const lineOffset = previousNewline + 1;
  const lineEnd = sourceBytes.indexOf(10, hit.offset);
  const lineBytes = sourceBytes.subarray(lineOffset, lineEnd < 0 ? sourceBytes.length : lineEnd);
  if (!sourceBytes.subarray(hit.offset, hit.end).equals(Buffer.from(hit.text, "utf8")))
    return undefined;
  let line: string;
  let prefix: string;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    line = decoder.decode(lineBytes);
    prefix = decoder.decode(lineBytes.subarray(0, hit.offset - lineOffset));
  } catch {
    return undefined;
  }
  const start = prefix.length;
  if (line.slice(start, start + hit.text.length) !== hit.text) return undefined;
  return {
    candidate: {
      start,
      end: start + hit.text.length,
      move,
      kind: hit.kind as ReferenceKind,
      text: hit.text,
      ...(hit.resolvedPath !== undefined ? { resolvedPath: hit.resolvedPath } : {}),
    },
    lineOffset,
    line,
  };
}

/** 解決表の行を持たない出現を分類器に通し、no-op と停止理由を分ける (分類書 §1 の評価の順序)。 */
export function classifyContractCandidates(
  unresolvedHits: readonly RewriteInputHit[],
  allHits: readonly RewriteInputHit[],
  input: ContractTreeInput,
): ContractCandidateClassification {
  const noOps = new Map<string, ContractNoOpClass>();
  const pendingReasons = new Map<string, string>();
  assertMachineReadSources(input);
  const classify = input.classify;
  const occurrenceCounts = new Map<string, number>();
  for (const hit of allHits) {
    const key = occurrenceKey(hit);
    occurrenceCounts.set(key, (occurrenceCounts.get(key) ?? 0) + 1);
  }
  const entries: TreeEntry[] = input.baseEntries.map((entry) => ({
    ...entry,
    type: entry.mode === "160000" ? "commit" : "blob",
    pathBytes: Buffer.from(entry.path, "utf8"),
  }));
  const tree = { entries, blobs: input.baseBlobs };
  for (const hit of unresolvedHits) {
    const key = occurrenceKey(hit);
    pendingReasons.set(key, "unresolved");
    if (!classify || !NO_OP_CANDIDATE_KINDS.has(hit.kind) || occurrenceCounts.get(key) !== 1)
      continue;
    const move = input.moves.find((item) => item.from === hit.from);
    const sourceBytes = input.baseBlobs.get(hit.blob);
    const located = move && sourceBytes && classifierCandidate(hit, move, sourceBytes);
    if (!sourceBytes || !located) continue;
    const result = classify({
      candidate: located.candidate,
      context: {
        file: hit.file,
        blob: hit.blob,
        sourceBytes,
        lineOffset: located.lineOffset,
        line: located.line,
      },
      tree,
      resolutionRows: [],
    });
    if (result.action === "no-op") {
      noOps.set(key, result.contract_class);
      pendingReasons.delete(key);
    } else if (result.action === "stop") {
      pendingReasons.set(key, result.pending_reason);
    }
  }
  return { noOps, pendingReasons };
}

function gitBlobOid(bytes: Buffer): string {
  return createHash("sha1")
    .update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`, "ascii"), bytes]))
    .digest("hex");
}

interface HeadMapInput {
  readonly moves: readonly RewriteMove[];
  readonly baseBlobs: ReadonlyMap<string, Buffer>;
  readonly targetEntries: readonly TreePlanEntry[];
  readonly edits: readonly PlannedRewrite[];
}

/** no-op の出現の exact head 側の座標を、移動表と計画した書き換えの byte 写像から導く。 */
function headCoordinates(
  hit: RewriteInputHit,
  map: HeadMapInput,
): ContractClassObservation["head"] | undefined {
  const headFile = mapMovedPath(hit.file, map.moves) ?? hit.file;
  const target = map.targetEntries.find((entry) => entry.path === headFile);
  if (!target) return undefined;
  let delta = 0;
  for (const edit of map.edits) {
    if (edit.file !== hit.file || edit.blob !== hit.blob) continue;
    if (edit.offset < hit.end && edit.end > hit.offset) return undefined;
    if (edit.end <= hit.offset)
      delta += Buffer.byteLength(edit.replacement, "utf8") - (edit.end - edit.offset);
  }
  const bytes = target.bytes ?? map.baseBlobs.get(target.oid);
  const offset = hit.offset + delta;
  const end = offset + Buffer.byteLength(hit.text, "utf8");
  if (!bytes?.subarray(offset, end).equals(Buffer.from(hit.text, "utf8"))) return undefined;
  return {
    file: headFile,
    blob: target.bytes ? gitBlobOid(target.bytes) : target.oid,
    offset,
    end,
  };
}

function suffixLexical(
  hit: RewriteInputHit,
  move: RewriteMove | undefined,
): "stable" | "changed" | null {
  if (!move) return null;
  const parts = hit.text.split("/");
  if (parts.some((part) => !part)) return null;
  const from = move.from.split("/");
  const to = move.to.split("/");
  if (parts.length > from.length || from.slice(-parts.length).join("/") !== hit.text) return null;
  if (parts.length > to.length || to.slice(-parts.length).join("/") !== hit.text) return "changed";
  return "stable";
}

function suffixExclusion(
  hit: RewriteInputHit,
  input: ContractTreeInput,
  machineRead: ReadonlySet<string>,
): SuffixExclusionReason {
  if (!hit.file.endsWith(".md") || machineRead.has(hit.file)) return "out_of_scope_context";
  const source = input.baseBlobs.get(hit.blob);
  const previous = source && hit.offset > 0 ? source[hit.offset - 1] : undefined;
  if (previous === 0x2f || previous === 0x5c) return "e1";
  return source && inSearchCodeSpan(source, hit) ? "e3" : "e5";
}

/**
 * (e3): 出現を含む inline の code span が command・glob・pathspec である (空白・tab か glob の
 * 記号を含む。例 `git ls-files tests`)。code span は同じ行の同じ長さの backtick の対で取る。
 */
function inSearchCodeSpan(source: Buffer, hit: RewriteInputHit): boolean {
  const lineStart = hit.offset === 0 ? 0 : source.lastIndexOf(10, hit.offset - 1) + 1;
  const lineEnd = source.indexOf(10, hit.offset);
  const line = source.subarray(lineStart, lineEnd < 0 ? source.length : lineEnd).toString("latin1");
  const at = hit.offset - lineStart;
  const ticks = /`+/g;
  for (let open = ticks.exec(line); open; open = ticks.exec(line)) {
    const fence = open[0];
    const start = open.index + fence.length;
    let close = line.indexOf(fence, start);
    while (close >= 0 && (line[close - 1] === "`" || line[close + fence.length] === "`"))
      close = line.indexOf(fence, close + fence.length);
    if (close < 0) continue;
    ticks.lastIndex = close + fence.length;
    if (at < start || at + (hit.end - hit.offset) > close) continue;
    return /[ \t*?[\]{}]/.test(line.slice(start, close).trim());
  }
  return false;
}

export interface ContractReportInput extends ContractTreeInput {
  readonly classification: ContractCandidateClassification;
  readonly unresolvedHits: readonly RewriteInputHit[];
  /** 計画した target tree。無い (tree の計画が止まった) ときは HEAD 座標を導けない。 */
  readonly targetEntries?: readonly TreePlanEntry[];
  readonly edits: readonly PlannedRewrite[];
}

export interface ContractReportResult {
  readonly aggregation: ContractReportAggregation;
  /** 件数・digest・HEAD 座標とともに報告に記録した no-op の出現 (停止を免除してよいもの)。 */
  readonly recorded: ReadonlySet<string>;
  readonly machineRead: MachineReadReport;
}

/** no-op の出現を HEAD 座標つきで `contract_classes` に集計する。記録できたものだけを返す。 */
export function buildContractReport(input: ContractReportInput): ContractReportResult {
  const observations: ContractClassObservation[] = [];
  const recorded = new Set<string>();
  const machineRead = machineReadReport(input);
  const machineReadPaths = new Set(machineRead.paths);
  const excludedCounts: Record<SuffixExclusionReason, number> = {
    out_of_scope_context: 0,
    e1: 0,
    e3: 0,
    e5: 0,
    basename_changed: 0,
  };
  let upperBound = 0;
  for (const hit of input.unresolvedHits) {
    const key = occurrenceKey(hit);
    const className = input.classification.noOps.get(key);
    const head =
      className && input.targetEntries
        ? headCoordinates(hit, {
            moves: input.moves,
            baseBlobs: input.baseBlobs,
            targetEntries: input.targetEntries,
            edits: input.edits,
          })
        : undefined;
    if (className && head) {
      recorded.add(key);
      const { file, blob, offset, end, text } = hit;
      observations.push({
        className,
        source: { file, blob, offset, end, text },
        outcome: "no-op",
        head,
      });
    }
    if (!NO_OP_CANDIDATE_KINDS.has(hit.kind)) continue;
    const lexical = suffixLexical(
      hit,
      input.moves.find((move) => move.from === hit.from),
    );
    if (!lexical) continue;
    upperBound += 1;
    if (recorded.has(key) && className === "suffix_stable") continue;
    excludedCounts[
      lexical === "changed" ? "basename_changed" : suffixExclusion(hit, input, machineReadPaths)
    ] += 1;
  }
  const aggregation = aggregateContractReport({
    classObservations: observations,
    pathDemotionReasons: [],
    suffixCounts: { upperBound, excludedCounts },
  });
  return { aggregation, recorded, machineRead };
}
