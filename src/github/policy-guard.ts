/**
 * Harness Policy Guard 段 A: PR 入口の決定的検査 (issue #2556)。
 * 契約: dev/docs/design/harness/L6-function-design/harness-policy-guard.md §4 / §5 / §8。
 * oracle: CANDIDATE-U-HPG-001〜010。
 *
 * 純粋関数。LLM・secret・network・PR 本文を使わず、同じ入力は同じ結果を返す。
 * ポリシー文書の path と id の接頭辞は `PolicyGuardConfig` で受け取り、この本体には埋め込まない
 * (既定値は呼び出し側 policy-guard-cli.ts が持つ)。
 * 人間の操作 (承認・ack・ラベル操作・専用アカウント・PR 本文の宣言) を表す入力は持たない (HP-001)。
 */

import { posix } from "node:path";
import { dualRootDirs, placedDocId } from "../shared/dual-root-docs.ts";
import type { GitChange } from "./git-diff.ts";
import { detectBaselineRaise } from "./policy-guard-baseline.ts";

export interface PolicyGuardConfig {
  policyPath: string;
  idPrefix: string;
}

/**
 * PO の指示の出どころの証拠 (UTV4-FR-001、L6 §12)。merge-base 側の既存の決定台帳の本文と、
 * head 側 (PR の head) の policyPath の sha256。自己申告の項目 (origin / quote / headSha) は持たない。
 * 読めない・無いものは null (fail-close)。
 */
export interface PoLedgerEvidence {
  ledgerText: string | null;
  policyHeadDigest: string | null;
}

export type ProvenanceVerdict = { ok: true } | { ok: false; reason: string };

/** 出どころの検査 (UTV4-FR-001) の port。実装は policy-guard-provenance.ts。 */
export interface ProvenancePort {
  verify(
    evidence: PoLedgerEvidence,
    context: { prNumber: number; policyPath: string; paths: readonly string[] },
  ): ProvenanceVerdict;
}

/**
 * baseline file の merge-base 時点と head 時点の内容。無い・削除は null。
 * root の移動 (#2868) では、base は移動元の内容。
 */
export interface BaselineSnapshot {
  path: string;
  base: string | null;
  head: string | null;
}

export interface PolicyStageAInput {
  config: PolicyGuardConfig;
  /** merge-base 基点の変更一覧。 */
  changes: readonly GitChange[];
  prNumber: number;
  /** merge-base 側の台帳の証拠。取得できなければ null。 */
  ledger: PoLedgerEvidence | null;
  provenance: ProvenancePort | null;
  baselines: readonly BaselineSnapshot[];
}

export interface PolicyFinding {
  /** `<idPrefix>-008` (ポリシー文書の改変) または `<idPrefix>-002` (baseline の引き上げ)。 */
  id: string;
  code: string;
  detail: string;
  path?: string;
}

export interface PolicyStageAResult {
  targeted: boolean;
  state: "success" | "failure" | "pending";
  description: string;
  findings: PolicyFinding[];
}

/**
 * 対象 path の定義 (L6 §4)。段 A・request の生成・merge gate が同じ定数を読む。
 * 再編 (#2868) の前後で対象が変わらないよう、旧配置 (docs/) と新配置 (dev/docs/) の両方を見る。
 * 通常の設計文書 (docs/design/**) は対象外 (PO 判断 2026-12-15: ポリシー違反は harness 自身の規則の変更でだけ生じる)。
 */
export const POLICY_TARGET_PREFIXES = dualRootDirs("docs/governance/candidates/");
export const POLICY_TARGET_EXACT = [
  "CLAUDE.md",
  ".claude/CLAUDE.md",
  "AGENTS.md",
  "dev/docs/design/harness/L6-function-design/harness-policy-guard.md",
] as const;

/**
 * 許容量ではなく網羅の台帳である baseline。増やすことが正当なので引き上げ検査から外す。
 * 追加する変更はそれ自体が HP-002 の判定対象 (docs/governance は対象 path)。
 */
export const BASELINE_RATCHET_EXEMPT = ["dev/docs/governance/redteam-baseline.json"] as const;

const GOVERNANCE_DIRS = dualRootDirs("docs/governance");

/** 統制文書の dir (旧・新どちらの root でも) の直下にある file か。 */
const isDirectGovernanceFile = (path: string): boolean =>
  GOVERNANCE_DIRS.includes(posix.dirname(path));

export const isBaselinePath = (path: string): boolean =>
  isDirectGovernanceFile(path) && /.-baseline\.json$/u.test(path);

/** 移動の前後で同じ文書か (文書 ID で比べる)。 */
const isSameDoc = (left: string, right: string): boolean =>
  placedDocId(left) === placedDocId(right);

export function isPolicyTargetPath(path: string, config: PolicyGuardConfig): boolean {
  if (isPolicyDocument(path, config)) return true;
  if (POLICY_TARGET_EXACT.some((exact) => isSameDoc(path, exact))) return true;
  if (POLICY_TARGET_PREFIXES.some((prefix) => path.startsWith(prefix))) return true;
  if (GOVERNANCE_DIRS.some((dir) => path.startsWith(`${dir}/`)) && path.endsWith(".md"))
    return true;
  return isDirectGovernanceFile(path) && path.endsWith(".json");
}

/** 設定の policyPath と同じ文書か (旧・新どちらの配置でも)。 */
export const isPolicyDocument = (path: string, config: PolicyGuardConfig): boolean =>
  isSameDoc(path, config.policyPath);

function changedPaths(changes: readonly GitChange[]): string[] {
  return changes.flatMap((change) =>
    change.kind === "renamed" ? [change.from, change.path] : [change.path],
  );
}

function configProblem(config: PolicyGuardConfig): string | null {
  if (typeof config.idPrefix !== "string" || !/^[A-Z][A-Z0-9]*$/u.test(config.idPrefix))
    return "idPrefix が不正";
  const path = config.policyPath;
  if (typeof path !== "string" || path === "" || path.startsWith("/") || path.includes(".."))
    return "policyPath が不正";
  if (path.includes("\\") || path.includes("\0")) return "policyPath が不正";
  return null;
}

function provenanceFindings(input: PolicyStageAInput): PolicyFinding[] {
  const id = `${input.config.idPrefix}-008`;
  const path = input.config.policyPath;
  const fail = (code: string, detail: string): PolicyFinding[] => [{ id, code, detail, path }];
  const evidence = input.ledger;
  if (!evidence) return fail("po_record_missing", "PO の指示の台帳の行が無い (ポリシー文書は不変)");
  if (!input.provenance) return fail("provenance_port_unavailable", "出どころの検査が使えない");
  const paths = changedPaths(input.changes).filter((p) => isPolicyTargetPath(p, input.config));
  let verdict: ProvenanceVerdict | undefined;
  try {
    verdict = input.provenance.verify(evidence, {
      prNumber: input.prNumber,
      policyPath: path,
      paths,
    });
  } catch {
    return fail("provenance_port_error", "出どころの検査が例外で失敗した");
  }
  return verdict?.ok === true
    ? []
    : fail("provenance_rejected", "出どころの検査が台帳の行を受理しなかった");
}

function baselineFindings(input: PolicyStageAInput, paths: readonly string[]): PolicyFinding[] {
  const id = `${input.config.idPrefix}-002`;
  const findings: PolicyFinding[] = [];
  const changed = [
    ...new Set(
      paths.filter(
        (path) =>
          isBaselinePath(path) &&
          !BASELINE_RATCHET_EXEMPT.some((exempt) => isSameDoc(path, exempt)),
      ),
    ),
  ].sort();
  for (const path of changed) {
    const snapshot = input.baselines.find((item) => item.path === path);
    if (!snapshot) {
      findings.push({ id, code: "baseline_snapshot_missing", detail: "内容を読めない", path });
      continue;
    }
    const result = detectBaselineRaise(snapshot.base, snapshot.head);
    if (!result.ok) findings.push({ id, code: result.reason, detail: "JSON として読めない", path });
    else
      for (const raise of result.raises)
        findings.push({ id, code: "baseline_raised", detail: raise, path });
  }
  return findings;
}

export function checkPolicyStageA(input: PolicyStageAInput): PolicyStageAResult {
  const problem = configProblem(input.config);
  if (problem) {
    return {
      targeted: true,
      state: "failure",
      description: `policy guard の設定が不正: ${problem}`,
      findings: [
        { id: "POLICY", code: "config_invalid", detail: problem, path: input.config.policyPath },
      ],
    };
  }
  const paths = changedPaths(input.changes);
  if (!paths.some((path) => isPolicyTargetPath(path, input.config)))
    return { targeted: false, state: "success", description: "対象外", findings: [] };
  const findings: PolicyFinding[] = [];
  if (paths.some((path) => isPolicyDocument(path, input.config)))
    findings.push(...provenanceFindings(input));
  findings.push(...baselineFindings(input, paths));
  if (findings.length === 0)
    return { targeted: true, state: "pending", description: "review の判定待ち", findings };
  const ids = [...new Set(findings.map((finding) => finding.id))].join(",");
  return { targeted: true, state: "failure", description: `${ids} に違反`, findings };
}
