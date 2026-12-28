// 再実行の記録の出所の検査 (Issue #2564、親 #2482)。契約: redteam-rerun-tool.md §8。
// strengthening だけ。既存の finding の rule は変えない。純粋関数で、例外を投げない。
import type { AttackRecord, Finding, Scenario } from "./contract.ts";
import { compareFindings } from "./contract.ts";
import { RECEIPTS_DIR, receiptDigest, recordKey, TEST_PATH } from "./rerun.ts";

export interface HeadRecord {
  readonly fileName: string;
  readonly record: AttackRecord;
}

export interface AttemptEvent {
  readonly exactHead: string;
  /** `beginReviewAttempt` が決めた provider。 */
  readonly provider: string;
  readonly authorFamily: string;
  readonly redteamReceiptDigests: readonly string[];
}

/** CI の harness-check が H1 で実行した結果 (シナリオごとの test 件数)。 */
export type CiResults = Readonly<
  Record<string, { readonly total: number; readonly failed: number }>
>;

export interface MergeContext {
  /** H1 = review の exact HEAD。 */
  readonly exactHead: string;
  readonly attempts: readonly AttemptEvent[];
  readonly ci?: CiResults;
  /** exact HEAD の PASS を出した reviewer の family。無ければ undefined。 */
  readonly passReviewerFamily?: string;
}

export interface ProvenanceInput {
  readonly records: readonly HeadRecord[];
  readonly baseRecords: readonly AttackRecord[];
  /** receiptPath -> 読めた JSON。file が無ければ鍵を持たない。 */
  readonly receipts: Readonly<Record<string, unknown>>;
  readonly scenarios: readonly Scenario[];
  /** R 時点の git blob の SHA。無ければ undefined。 */
  readonly blobShaAt: (revision: string, path: string) => string | undefined;
  /** merge 時の照合。guard 時 (receipt と CI が未着) は渡さない。 */
  readonly merge?: MergeContext;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function provenanceOf(record: AttackRecord): { path: string; digest: string } | undefined {
  const p = (record as { provenance?: unknown } | undefined)?.provenance;
  if (!isObj(p) || typeof p.receiptPath !== "string" || typeof p.receiptDigest !== "string") {
    return undefined;
  }
  return { path: p.receiptPath, digest: p.receiptDigest };
}

const inReceiptsDir = (p: string): boolean =>
  p.startsWith(`${RECEIPTS_DIR}/`) && !p.split("/").includes("..") && p.endsWith(".json");

const get = (o: unknown, k: string): unknown => (isObj(o) ? o[k] : undefined);

function mismatchedFields(record: AttackRecord, receipt: Obj, digest: string): string[] {
  const bad: string[] = [];
  if (receiptDigest(receipt) !== digest) bad.push("receiptDigest");
  for (const f of ["scenarioId", "targetRevision", "outcome", "attackerFamily", "authorFamily"]) {
    if (get(record, f) !== receipt[f]) bad.push(f);
  }
  if (receipt.runnerProvider !== get(record, "attackerFamily")) bad.push("runnerProvider");
  return bad;
}

function blobMismatches(input: ProvenanceInput, record: AttackRecord, receipt: Obj): string[] {
  const rev = get(record, "targetRevision");
  const scenario = input.scenarios.find((s) => s.id === get(record, "scenarioId"));
  if (typeof rev !== "string" || !scenario) return [];
  const bad: string[] = [];
  const testSha = input.blobShaAt(rev, scenario.regressionTest || TEST_PATH);
  if (testSha === undefined || receipt.testBlobDigest !== testSha) bad.push("testBlobDigest");
  const defenseSha = input.blobShaAt(rev, scenario.defenseRef);
  if (defenseSha === undefined || receipt.defenseBlobDigest !== defenseSha) {
    bad.push("defenseBlobDigest");
  }
  return bad;
}

function provenanceFindings(input: ProvenanceInput, h: HeadRecord): Finding[] {
  const prov = provenanceOf(h.record);
  const receipt = prov ? input.receipts[prov.path] : undefined;
  if (!prov || !inReceiptsDir(prov.path) || !isObj(receipt)) {
    return [{ rule: "record_provenance_missing", subject: h.fileName }];
  }
  const bad = [
    ...mismatchedFields(h.record, receipt, prov.digest),
    ...blobMismatches(input, h.record, receipt),
  ];
  return bad.length === 0
    ? []
    : [{ rule: "record_provenance_mismatch", subject: h.fileName, detail: bad.join(",") }];
}

function ciOutcome(ci: CiResults | undefined, id: unknown): "blocked" | "succeeded" | undefined {
  const r = typeof id === "string" && ci && Object.hasOwn(ci, id) ? ci[id] : undefined;
  if (!r || !Number.isInteger(r.total) || !Number.isInteger(r.failed) || r.total <= 0) {
    return undefined;
  }
  return r.failed > 0 ? "succeeded" : "blocked";
}

function mergeFindings(merge: MergeContext, h: HeadRecord): Finding[] {
  const out: Finding[] = [];
  const digest = provenanceOf(h.record)?.digest;
  const attacker = get(h.record, "attackerFamily");
  const bound = merge.attempts.some(
    (a) =>
      a.exactHead === merge.exactHead &&
      digest !== undefined &&
      Array.isArray(a.redteamReceiptDigests) &&
      a.redteamReceiptDigests.includes(digest) &&
      a.provider === attacker &&
      a.authorFamily === get(h.record, "authorFamily"),
  );
  if (!bound) out.push({ rule: "record_execution_unbound", subject: h.fileName });
  const derived = ciOutcome(merge.ci, get(h.record, "scenarioId"));
  if (derived === undefined || derived !== get(h.record, "outcome")) {
    out.push({ rule: "record_outcome_unreproduced", subject: h.fileName });
  }
  if (merge.passReviewerFamily === undefined || merge.passReviewerFamily !== attacker) {
    out.push({ rule: "record_family_unattested", subject: h.fileName });
  }
  return out;
}

/** §8: base に同じ (scenarioId, targetRevision, outcome) が無い新規の記録だけを検査する。 */
export function rerunProvenanceFindings(input: ProvenanceInput): Finding[] {
  const base = new Set(input.baseRecords.map(recordKey));
  const findings: Finding[] = [];
  for (const h of input.records) {
    if (base.has(recordKey(h.record))) continue;
    findings.push(...provenanceFindings(input, h));
    if (input.merge) findings.push(...mergeFindings(input.merge, h));
  }
  return findings.sort(compareFindings);
}
