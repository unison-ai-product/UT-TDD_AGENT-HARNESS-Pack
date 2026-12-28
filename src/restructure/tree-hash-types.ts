import type { MoveTableMove } from "./move-table-validation.ts";

export type CheckStatus = "pass" | "fail" | "not_run";
export type Verdict = "success" | "partial" | "failure";
export type FailureClass =
  | "input_missing"
  | "trusted_base_invalid"
  | "effective_tree_mismatch"
  | "bookkeeping_invalid"
  | "digest_mismatch"
  | "base_not_ancestor_of_head"
  | "object_format_unsupported"
  | "table_invalid"
  | "codemod_stopped"
  | "tree_mismatch"
  | "nondeterministic"
  | "checkout_dirty";
export interface Failure {
  exit: 0 | 1 | 2 | 3 | 4;
  classification?: FailureClass;
  rule?: number;
  missing?: string | string[];
  ok: boolean;
}
export interface TreeEntrySummary {
  mode: string;
  blob: string;
  type: string;
}
export interface MismatchEntry {
  path: string;
  classification: string;
  role?: string;
  mode_also_differs?: boolean;
  eol_only?: boolean;
  diff?: string;
  expected: { mode: string; blob: string } | null;
  actual: { mode: string; blob: string } | null;
}
export interface MismatchReport {
  counts: Record<string, number>;
  entries: MismatchEntry[];
}
export interface VerificationResult {
  inputs: {
    base_commit: string;
    move_table: { path: string; sha256: string };
    resolution_table: { path: string; sha256: string };
    codemod_commit: string;
    exact_head: string;
    object_format: string;
    trusted_base?: string;
    effective_tree?: string;
    overlaid_paths?: string[];
  };
  expected_tree: string;
  actual_tree: string;
  match: boolean;
  rerun_expected_tree: string;
  rerun_diff: number;
  mismatch: MismatchReport;
}
export interface EnvironmentEvidence {
  os: string;
  git: string;
  node: string;
  autocrlf: string;
  result_sha256: string;
  status_porcelain_empty: boolean;
}
export interface VerificationRecord {
  environments: EnvironmentEvidence[];
  independent_checks: Record<string, CheckStatus>;
  kind: "tree_hash_verification";
  result: VerificationResult;
  result_sha256: string;
  schema_version: 1;
  verdict: Verdict;
}
export type Outcome = Failure & Record<string, unknown>;
export interface TableInput {
  path: string;
  sha256: string;
  doc?: { base_commit: string; moves: MoveTableMove[] };
}
export interface TestCodemodPort {
  run(input: { repoDir: string; baseCommit: string; runNumber: number }): {
    expectedTree?: string;
    rewrittenFiles?: string[];
    report?: Record<string, unknown>;
    stop?: string;
  };
}
export interface TreeHashInput extends Record<string, unknown> {
  repoDir: string;
  baseCommit: string;
  codemodCommit: string;
  exactHead: string;
  moveTable: TableInput;
  trustedBase?: string;
  trustedExpectedTree?: (input: {
    repoDir: string;
    trustedBase: string;
  }) => TrustedExpectedTreeBuild;
  testCodemodPort?: TestCodemodPort;
  workRoot?: string;
  beforeStatusCheck?: string;
  measuredIndependentChecks?: Record<string, CheckStatus>;
  environments?: EnvironmentEvidence[];
  independentChecks?: Record<string, CheckStatus>;
  rpChecks?: Record<string, CheckStatus>;
}

export interface TrustedExpectedTreeSuccess {
  ok: true;
  trustedBase: string;
  t0Commit: string;
  effectiveTreeOid: string;
  overlaidPaths: readonly string[];
  treeOid: string;
  report: Record<string, unknown>;
  treeEntries: ReadonlyMap<string, unknown>;
  effectiveTreeEntries: ReadonlyMap<string, unknown>;
}

export interface TrustedExpectedTreeFailure {
  ok: false;
  reasons: Array<{ code: string; path?: string; detail?: string }>;
}

export type TrustedExpectedTreeBuild = TrustedExpectedTreeSuccess | TrustedExpectedTreeFailure;
