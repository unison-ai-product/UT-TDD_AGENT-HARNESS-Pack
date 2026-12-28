import type { ContractReportAggregation } from "./contract-report-aggregation.ts";
import {
  buildContractReport,
  type ContractCandidateClassification,
  type ContractOccurrenceClassifier,
  classifyContractCandidates,
  type MachineReadReport,
} from "./contract-report-producer.ts";
import { occurrenceKey } from "./occurrence-key.ts";
import { excludePinnedCodemodEntryHits } from "./pinned-codemod-entry.ts";
import { checkMovedAttributes } from "./reference-attributes.ts";
import { type GitTreeEntry, writeGitBlobs, writeGitTreeCommit } from "./reference-commit.ts";
import {
  projectReferenceHit,
  projectUnchangedReferenceHit,
  type ReferenceReportHit,
} from "./reference-report-hit.ts";
import { inspectResolutions } from "./reference-resolution.ts";
import {
  type PlannedRewrite,
  planReferenceRewrites,
  type RewriteInputHit,
  type RewriteMove,
  type RewriteResolution,
} from "./reference-rewrite.ts";
import { planReferenceTree, type TreePlanEntry } from "./reference-tree-plan.ts";
import type { ResolutionSelection, ResolutionTableBlob } from "./resolution-selection.ts";

export interface ReferenceCodemodReport {
  report_kind: "restructure-codemod";
  base_commit: string;
  move_table_path: string;
  move_table_sha256: string;
  codemod_commit: string;
  resolution_table: {
    status: "selected" | "empty" | "blocked";
    path: string;
    sha256: string;
    reason?: string;
  };
  counts: Readonly<Record<string, number>>;
  hits: readonly ReferenceReportHit[];
  stop_reasons: readonly {
    reason: CodemodStop["reason"];
    occurrences: readonly ReferenceReportHit[];
    paths?: readonly string[];
  }[];
  stopped: readonly ReportedCodemodStop[];
  tail_generic: readonly ReferenceReportHit[];
  excluded: readonly ReferenceReportHit[];
  unclassified_count: number;
  unclassified: readonly (ReferenceReportHit & { pending_reason: string })[];
  contract_classes: ContractReportAggregation["contract_classes"];
  machine_read_md: MachineReadReport;
  path_demoted: ContractReportAggregation["path_demoted"];
  moved_file_count: number;
  rewritten_file_count: number;
  tree_oid?: string;
  effective_tree?: string;
}

export interface CodemodStop {
  reason:
    | "blocked_link"
    | "blocked_binary"
    | "unresolved"
    | "resolution_malformed"
    | "resolution_ambiguous"
    | "resolution_supersedes_invalid"
    | "resolution_stale"
    | "resolution_not_needed"
    | "attribute_change"
    | "case_collision";
  hits?: readonly RewriteInputHit[];
  paths?: readonly string[];
}

export type ReportedCodemodStop = Omit<CodemodStop, "hits"> & {
  hits?: readonly ReferenceReportHit[];
};

export type BuildRestructureCommitResult =
  | { ok: true; commitOid: string; treeOid: string; report: ReferenceCodemodReport }
  | { ok: false; report: ReferenceCodemodReport };

export interface BuildRestructureCommitInput {
  repo: string;
  baseCommit: string;
  codemodCommit: string;
  moveTablePath: string;
  moveTableSha256: string;
  moves: readonly RewriteMove[];
  baseEntries: readonly GitTreeEntry[];
  baseBlobs: ReadonlyMap<string, Buffer>;
  hits: readonly RewriteInputHit[];
  counts: Readonly<Record<string, number>>;
  resolutionTables: readonly ResolutionTableBlob[];
  selection?: ResolutionSelection;
  normalizePath: (path: string) => string;
  commitMessage: string;
  effectiveTree?: string;
  /**
   * 契約分類の分類器 (`classifyContractOccurrence`)。無いときは no-op 分類を停止の免除に使わない
   * (fail-close)。分類器は marked / typescript を読むので、producer は静的に import しない。
   */
  classifyOccurrence?: ContractOccurrenceClassifier;
}

const REASON_ORDER: readonly CodemodStop["reason"][] = [
  "blocked_link",
  "blocked_binary",
  "unresolved",
  "resolution_malformed",
  "resolution_ambiguous",
  "resolution_supersedes_invalid",
  "resolution_stale",
  "resolution_not_needed",
  "attribute_change",
  "case_collision",
];

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function hitOrder(left: RewriteInputHit, right: RewriteInputHit): number {
  return (
    compareUtf8(left.file, right.file) ||
    left.offset - right.offset ||
    compareUtf8(left.from, right.from) ||
    compareUtf8(left.kind, right.kind)
  );
}

function countsAfterPinnedEntryExclusion({
  counts,
  originalHits,
  retainedHits,
  excludedCount,
}: {
  counts: BuildRestructureCommitInput["counts"];
  originalHits: readonly RewriteInputHit[];
  retainedHits: readonly RewriteInputHit[];
  excludedCount: number;
}): BuildRestructureCommitInput["counts"] {
  const adjusted = { ...counts };
  for (const [key, value] of Object.entries(counts)) {
    if (key === "excluded_pinned") continue;
    const delta =
      originalHits.filter((hit) => hit.kind === key).length -
      retainedHits.filter((hit) => hit.kind === key).length;
    if (delta > 0) adjusted[key] = Math.max(0, value - delta);
  }
  if (excludedCount > 0) adjusted.excluded_pinned = (adjusted.excluded_pinned ?? 0) + excludedCount;
  return adjusted;
}

function orderStops(stops: readonly CodemodStop[]): CodemodStop[] {
  const order = new Map(REASON_ORDER.map((reason, index) => [reason, index]));
  const grouped = new Map<CodemodStop["reason"], CodemodStop>();
  for (const stop of stops) {
    const existing = grouped.get(stop.reason);
    if (existing) {
      if (stop.hits) existing.hits = [...(existing.hits ?? []), ...stop.hits];
      if (stop.paths) existing.paths = [...(existing.paths ?? []), ...stop.paths];
    } else {
      grouped.set(stop.reason, { ...stop });
    }
  }
  return [...grouped.values()]
    .map((stop) => ({
      ...stop,
      ...(stop.hits
        ? {
            hits: [
              ...new Map(
                stop.hits.map((hit) => [`${hit.file}\0${hit.offset}\0${hit.kind}`, hit]),
              ).values(),
            ].sort(hitOrder),
          }
        : {}),
      ...(stop.paths ? { paths: [...new Set(stop.paths)].sort(compareUtf8) } : {}),
    }))
    .sort((left, right) => (order.get(left.reason) ?? 0) - (order.get(right.reason) ?? 0));
}

interface ContractReportFields {
  aggregation: ContractReportAggregation;
  machineRead: MachineReadReport;
  pendingReasons: ReadonlyMap<string, string>;
}

interface MakeReportInput {
  input: BuildRestructureCommitInput;
  contract: ContractReportFields;
  appliedEdits?: readonly PlannedRewrite[];
  resolution: {
    status: "selected" | "empty" | "blocked";
    path: string;
    sha256: string;
    reason?: string;
  };
  stops: readonly CodemodStop[];
  movedFileCount?: number;
  rewrittenFileCount?: number;
  treeOid?: string;
}

function unclassifiedHits(
  stops: readonly ReportedCodemodStop[],
  pendingReasons: ReadonlyMap<string, string>,
): (ReferenceReportHit & { pending_reason: string })[] {
  const byKey = new Map<string, ReferenceReportHit>();
  for (const stop of stops) {
    if (stop.reason !== "unresolved") continue;
    for (const hit of stop.hits ?? []) byKey.set(occurrenceKey(hit), hit);
  }
  return [...byKey]
    .map(([key, hit]) => ({ ...hit, pending_reason: pendingReasons.get(key) ?? "unresolved" }))
    .sort(hitOrder);
}

function makeReport({
  input,
  contract,
  appliedEdits = [],
  resolution,
  stops,
  movedFileCount = 0,
  rewrittenFileCount = 0,
  treeOid,
}: MakeReportInput): ReferenceCodemodReport {
  const editsByOccurrence = new Map(
    appliedEdits.map((edit) => [occurrenceKey(edit), edit] as const),
  );
  const reportHits = input.hits.map((hit) => {
    const edit = editsByOccurrence.get(occurrenceKey(hit));
    return edit ? projectReferenceHit(hit, edit) : projectUnchangedReferenceHit(hit);
  });
  const reportStops: ReportedCodemodStop[] = orderStops(stops).map((stop) => {
    const { hits, ...summary } = stop;
    return {
      ...summary,
      ...(hits ? { hits: hits.map(projectUnchangedReferenceHit) } : {}),
    };
  });
  const unclassified = unclassifiedHits(reportStops, contract.pendingReasons);
  return {
    report_kind: "restructure-codemod",
    base_commit: input.baseCommit,
    move_table_path: input.moveTablePath,
    move_table_sha256: input.moveTableSha256,
    codemod_commit: input.codemodCommit,
    resolution_table: resolution,
    counts: input.counts,
    hits: reportHits,
    stop_reasons: reportStops.map((stop) => ({
      reason: stop.reason,
      occurrences: stop.hits ?? [],
      ...(stop.paths ? { paths: stop.paths } : {}),
    })),
    stopped: reportStops,
    tail_generic: reportHits.filter((hit) => hit.kind === "tail_generic").sort(hitOrder),
    excluded: reportHits
      .filter((hit) => ["excluded", "excluded_pinned", "excluded_foreign_repo"].includes(hit.kind))
      .sort(hitOrder),
    unclassified_count: unclassified.length,
    unclassified,
    contract_classes: contract.aggregation.contract_classes,
    machine_read_md: contract.machineRead,
    path_demoted: contract.aggregation.path_demoted,
    moved_file_count: movedFileCount,
    rewritten_file_count: rewrittenFileCount,
    ...(treeOid ? { tree_oid: treeOid } : {}),
    ...(input.effectiveTree ? { effective_tree: input.effectiveTree } : {}),
  };
}

function resolutionTableOf(
  resolution: ReturnType<typeof inspectResolutions<RewriteInputHit>>,
): MakeReportInput["resolution"] {
  if (!resolution.ok)
    return {
      status: "blocked",
      path: resolution.tablePath ?? "",
      sha256: resolution.sha256 ?? "",
      reason: resolution.reason,
    };
  return resolution.tablePath
    ? { status: "selected", path: resolution.tablePath, sha256: resolution.sha256 ?? "" }
    : { status: "empty", path: "", sha256: "" };
}

function writeExactCommit(
  input: BuildRestructureCommitInput,
  plannedEntries: readonly TreePlanEntry[],
): { commitOid: string; treeOid: string } {
  const targetEntries: GitTreeEntry[] = [];
  const rewritten = plannedEntries.filter((planned) => planned.bytes !== undefined);
  const written = writeGitBlobs({
    repo: input.repo,
    blobs: rewritten.map((planned) => planned.bytes as Buffer),
  });
  if (!written.ok) throw new Error("could not write rewritten blobs");
  let writtenIndex = 0;
  for (const planned of plannedEntries) {
    if (!planned.bytes) {
      targetEntries.push({ mode: planned.mode, oid: planned.oid, path: planned.path });
      continue;
    }
    const oid = written.oids[writtenIndex++];
    if (!oid) throw new Error(`missing rewritten blob object id for ${planned.path}`);
    targetEntries.push({ mode: planned.mode, oid, path: planned.path });
  }
  const commit = writeGitTreeCommit({
    repo: input.repo,
    baseCommit: input.baseCommit,
    baseEntries: input.baseEntries,
    targetEntries,
    message: input.commitMessage,
  });
  if (!commit.ok) throw new Error("could not write exact tree commit");
  return { commitOid: commit.commitOid, treeOid: commit.treeOid };
}

/** Construct the exact codemod tree and commit from one base scan and frozen inputs. */
export function buildRestructureCommit(
  input: BuildRestructureCommitInput,
): BuildRestructureCommitResult {
  const baseFileBlobs = new Map(input.baseEntries.map((entry) => [entry.path, entry.oid]));
  const pinResult = excludePinnedCodemodEntryHits({
    entries: input.baseEntries,
    blobs: input.baseBlobs,
    hits: input.hits,
  });
  const hits = pinResult.hits;
  const counts = countsAfterPinnedEntryExclusion({
    counts: input.counts,
    originalHits: input.hits,
    retainedHits: hits,
    excludedCount: pinResult.excludedCount,
  });
  const reportInput = { ...input, hits, counts };
  const resolution = inspectResolutions<RewriteInputHit>({
    moveTableSha256: input.moveTableSha256,
    tables: input.resolutionTables,
    hits,
    baseFileBlobs,
    baseBlobs: input.baseBlobs,
    ...(input.selection ? { selection: input.selection } : {}),
  });
  const resolutionTable = resolutionTableOf(resolution);
  const stops: CodemodStop[] = [];
  for (const kind of ["blocked_link", "blocked_binary"] as const) {
    const blocked = hits.filter((hit) => hit.kind === kind);
    if (blocked.length > 0) stops.push({ reason: kind, hits: blocked });
  }
  if (!resolution.ok) {
    stops.push({ reason: resolution.reason });
  }
  // no-op 分類 (prose_bare / suffix_stable) は、件数・digest・一覧・HEAD 座標を報告の
  // contract_classes に記録できた出現だけを停止の免除に使う (L6 classification §1)。
  const contractTree = {
    moves: input.moves,
    baseEntries: input.baseEntries,
    baseBlobs: input.baseBlobs,
    ...(resolution.ok && input.classifyOccurrence ? { classify: input.classifyOccurrence } : {}),
  };
  const classification: ContractCandidateClassification = classifyContractCandidates(
    resolution.unresolvedHits,
    hits,
    contractTree,
  );
  const isNoOp = (hit: RewriteInputHit): boolean => classification.noOps.has(occurrenceKey(hit));
  const unclassified = resolution.unresolvedHits.filter((hit) => !isNoOp(hit));
  if (unclassified.length > 0) {
    stops.push({ reason: "unresolved", hits: unclassified });
  }

  const manualResolutions: readonly RewriteResolution[] = resolution.ok ? resolution.entries : [];
  const rewritePlan = planReferenceRewrites({
    hits: hits.filter((hit) => !isNoOp(hit)),
    moves: input.moves,
    resolutions: manualResolutions,
  });
  let plannedEdits: readonly PlannedRewrite[] = [];
  if (!rewritePlan.ok) {
    stops.push({ reason: "unresolved", hits: rewritePlan.unresolved });
  } else {
    plannedEdits = rewritePlan.edits;
  }

  const attributeCheck = checkMovedAttributes({
    repo: input.repo,
    baseCommit: input.baseCommit,
    moves: input.moves,
    entries: input.baseEntries,
  });
  if (!attributeCheck.ok) {
    stops.push({ reason: "attribute_change", paths: attributeCheck.paths });
  }

  const treePlan = planReferenceTree({
    entries: input.baseEntries,
    blobs: input.baseBlobs,
    moves: input.moves,
    edits: plannedEdits,
    normalizePath: input.normalizePath,
  });
  if (!treePlan.ok && treePlan.reason === "attribute_change") {
    stops.push({ reason: "attribute_change", paths: treePlan.paths });
  } else if (!treePlan.ok && treePlan.reason === "case_collision") {
    stops.push({ reason: "case_collision", paths: treePlan.paths });
  } else if (!treePlan.ok) {
    throw new Error(`reference tree planning failed: ${treePlan.reason}`);
  }

  const contractReport = buildContractReport({
    ...contractTree,
    classification,
    unresolvedHits: resolution.unresolvedHits,
    ...(treePlan.ok ? { targetEntries: treePlan.entries } : {}),
    edits: plannedEdits,
  });
  const unrecorded = resolution.unresolvedHits.filter(
    (hit) => isNoOp(hit) && !contractReport.recorded.has(occurrenceKey(hit)),
  );
  if (unrecorded.length > 0) stops.push({ reason: "unresolved", hits: unrecorded });
  const contract: ContractReportFields = {
    aggregation: contractReport.aggregation,
    machineRead: contractReport.machineRead,
    pendingReasons: classification.pendingReasons,
  };

  if (stops.length > 0) {
    return {
      ok: false,
      report: makeReport({ input: reportInput, contract, resolution: resolutionTable, stops }),
    };
  }
  if (!treePlan.ok) throw new Error("target tree unavailable after successful preflight");

  const commit = writeExactCommit(input, treePlan.entries);
  const report = makeReport({
    input: reportInput,
    contract,
    appliedEdits: plannedEdits,
    resolution: resolutionTable,
    stops: [],
    movedFileCount: treePlan.movedFileCount,
    rewrittenFileCount: treePlan.rewrittenFileCount,
    treeOid: commit.treeOid,
  });
  return { ok: true, commitOid: commit.commitOid, treeOid: commit.treeOid, report };
}
