// 再編の独立した参照検査 (L6 restructure-codemod.md §9 検査 6・8、Issue #2238) の公開型。
// 走査・書き換えの module (reference-*.ts) は import しない。

import type { UrlPolicy } from "./independent-raw-scan.ts";

export type IndependentCheckStatus = "pass" | "fail";

export const CHECK6_REASONS = [
  "trusted_root_identity_mismatch",
  "absolute_path_unresolved",
  "url_occurrence_unresolved",
  "unpermitted_old_path_occurrence",
  "no_op_span_not_raw_path_occurrence",
  "keep_source_head_lineage_mismatch",
  "excluded_blob_lineage_mismatch",
  "report_not_admitted",
] as const;
export type Check6FailureReason = (typeof CHECK6_REASONS)[number];

export const CHECK8_REASONS = [
  "report_unreadable",
  "report_data_invalid",
  "report_input_identity_mismatch",
  "contract_occurrence_count_mismatch",
  "contract_occurrence_digest_mismatch",
  "contract_source_span_mismatch",
  "prose_bare_member_in_M",
  "resolved_occurrence_in_contract_list",
  "no_op_head_span_bytes_mismatch",
  "no_op_head_file_mismatch",
  "no_op_head_digest_mismatch",
  "no_op_head_mapping_not_one_to_one",
  "no_op_class_invalid",
] as const;
export type Check8FailureReason = (typeof CHECK8_REASONS)[number];

export interface Check6Result {
  status: IndependentCheckStatus;
  reasons: readonly Check6FailureReason[];
  evidence: {
    head_commit: string;
    head_tree: string;
    trusted_root_sha256?: string;
    [key: string]: unknown;
  };
}

export interface Check8Result {
  status: IndependentCheckStatus;
  reasons: readonly Check8FailureReason[];
}

/** 検査 1〜5・7 は別の入口の責務で、この API は検査 6 と 8 だけを返す。 */
export interface IndependentCheckResult {
  checks: { "6": Check6Result; "8": Check8Result };
}

export interface CheckPostMoveInput {
  baseCommit: string;
  moveTable: { path: string; sha256: string };
  head: string;
  codemodCommit: string;
  effectiveTree?: string;
  reportData: unknown;
  trustedRepoRoot?: { path: string };
}

export interface MoveEntry {
  from: string;
  to: string;
  kind: "file" | "dir";
}

export interface ReportOccurrence {
  file: string;
  blob: string;
  offset: number;
  end: number;
  text: string;
  head?: { file: string; blob: string; offset: number; end: number; klass: string };
}

export interface ReportContractClass {
  name: string;
  count: number;
  digest: string;
  occurrences: ReportOccurrence[];
}

export interface DecodedReport {
  baseCommit: string;
  moveTablePath: string;
  moveTableSha256: string;
  codemodCommit: string;
  effectiveTree?: string;
  treeOid?: string;
  resolution: { status: string; path: string; sha256: string };
  stopCount: number;
  unclassifiedCount: number;
  classes: ReportContractClass[];
  mPaths: string[];
  mDigest: string;
  excludedPinned: (ReportOccurrence & { kind: string; replacement: string })[];
}

export interface ResolutionRow {
  file: string;
  blob: string;
  offset: number;
  text: string;
  action: "keep" | "replace";
  replacement?: string;
}

export interface SelectedResolution {
  status: "selected" | "empty";
  path: string;
  sha256: string;
  rows: ResolutionRow[];
}

/** 検査 8 が admit した、検査 6 の入力。 */
export interface AdmittedReport {
  urls: UrlPolicy;
  reportPins: (ReportOccurrence & { kind: string; replacement: string })[];
  moves: MoveEntry[];
  noOps: ReportOccurrence[];
  mPaths: string[];
  resolution: SelectedResolution;
}
