// redteam の再実行と記録の道具の純粋関数 (Issue #2564、親 #2482)。
// 契約: dev/docs/design/harness/L6-function-design/redteam-rerun-tool.md (§3 §5 §6)
// file・環境変数・時刻・プロセスに触れない。入力を変更せず、不正な入力でも例外を投げない。
// 実行 (git・Vitest・file の書き込み) は後続の rerun-runner.ts が担う。
import { createHash } from "node:crypto";
import { canonicalJson } from "../feedback/review-identity.ts";
import { isReviewFamily } from "../shared/review-family.ts";
import {
  type AttackFamily,
  type AttackRecord,
  attackRecordAdmissionDenial,
  type Finding,
  lintAttackRecord,
  type Scenario,
  type SurfacePaths,
} from "./contract.ts";
import { prRerunDenial } from "./release-gate.ts";

export const AUDIT_DIR = ".ut-tdd/audit/redteam/";
export const RECEIPTS_DIR = ".ut-tdd/audit/redteam/receipts";
export const RECORDS_DIR_PATH = ".ut-tdd/audit/redteam/records";
export const TEST_PATH = "dev/tests/redteam-scenarios.test.ts";

const REVISION = /^[0-9a-f]{40}$/;
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** 同じ (scenarioId, targetRevision, outcome) の記録を同一とみなす鍵。 */
export const recordKey = (r: AttackRecord): string =>
  `${String(r?.scenarioId)}|${String(r?.targetRevision)}|${String(r?.outcome)}`;

const receiptDigestOf = (r: AttackRecord): string | undefined => {
  const p = (r as { provenance?: { receiptDigest?: unknown } } | undefined)?.provenance;
  return typeof p?.receiptDigest === "string" ? p.receiptDigest : undefined;
};

export interface PlanInput {
  readonly changedPaths: readonly string[];
  readonly scenarios: readonly Scenario[];
  readonly surfacePaths: SurfacePaths;
  /** head にある記録。 */
  readonly existingRecords: readonly AttackRecord[];
  /** base にある記録 (出所の証明なしに数えてよい)。 */
  readonly baseRecords?: readonly AttackRecord[];
  /** 過去の review attempt の事象の `redteamReceiptDigests` (出所が証明できる receipt の digest)。 */
  readonly attestedReceiptDigests?: readonly string[];
  /** 記録の targetRevision -> その commit から head への変更 path。解決できない commit は鍵を持たない。 */
  readonly diffSinceRevision: Readonly<Record<string, readonly string[]>>;
}

export interface PlanResult {
  readonly required: readonly string[];
  readonly alreadyCovered: readonly string[];
  readonly toRun: readonly string[];
  readonly findings: readonly Finding[];
}

function provenRecords(input: PlanInput): AttackRecord[] {
  const base = new Set((input.baseRecords ?? []).map(recordKey));
  const attested = new Set(input.attestedReceiptDigests ?? []);
  return input.existingRecords.filter((r) => {
    const digest = receiptDigestOf(r);
    return base.has(recordKey(r)) || (digest !== undefined && attested.has(digest));
  });
}

function coveredIds(input: PlanInput, required: ReadonlySet<string>): string[] {
  const ctx = {
    scenarioIds: new Set(input.scenarios.map((s) => s.id)),
    threatDerivedScenarioIds: new Set(
      input.scenarios.filter((s) => s.threatIds.length > 0).map((s) => s.id),
    ),
  };
  const covered = new Set<string>();
  for (const r of provenRecords(input)) {
    const id = r?.scenarioId;
    const rev = r?.targetRevision;
    if (typeof id !== "string" || !required.has(id) || typeof rev !== "string") continue;
    const since = Object.hasOwn(input.diffSinceRevision, rev)
      ? input.diffSinceRevision[rev]
      : undefined;
    if (!since || !lintAttackRecord(r, ctx).ok) continue;
    const scenario = input.scenarios.find((s) => s.id === id);
    if (!scenario) continue;
    const stale = prRerunDenial({
      changedPaths: since.filter((p) => !p.startsWith(AUDIT_DIR)),
      rerunScenarioIds: [],
      scenarios: [scenario],
      surfacePaths: input.surfacePaths,
    }).missing;
    if (stale.length === 0) covered.add(id);
  }
  return [...covered].sort();
}

/** §3: 要求されるシナリオを `prRerunDenial` と同じ規則で求め、再実行が要るものだけを返す。 */
export function planRedTeamRerun(input: PlanInput): PlanResult {
  const denial = prRerunDenial({
    changedPaths: input.changedPaths,
    rerunScenarioIds: [],
    scenarios: input.scenarios,
    surfacePaths: input.surfacePaths,
  });
  const missingSurface = denial.findings.filter((f) => f.rule === "surface_paths_missing");
  if (missingSurface.length > 0) {
    return { required: [], alreadyCovered: [], toRun: [], findings: missingSurface };
  }
  const required = [...denial.missing];
  const alreadyCovered = coveredIds(input, new Set(required));
  const toRun = required.filter((id) => !alreadyCovered.includes(id));
  return { required, alreadyCovered, toRun, findings: [] };
}

/** §6: attacker family は runtime の provider からだけ決める。ほかの欄では上書きできない。 */
export function rerunAttackerFamily(input: {
  readonly provider?: unknown;
}): AttackFamily | undefined {
  const p = input?.provider;
  return isReviewFamily(p) ? p : undefined;
}

export interface BuildInput {
  readonly scenario: Scenario;
  readonly targetRevision: string;
  readonly pr: number;
  readonly provider: unknown;
  readonly runnerModel: string;
  readonly authorFamily: unknown;
  readonly testBlobDigest: string;
  readonly defenseBlobDigest: string;
  /** 実行した test の結果。読めなかったときは undefined。 */
  readonly testCounts?: {
    readonly total: number;
    readonly passed: number;
    readonly failed: number;
  };
  readonly exitCode?: number;
  /** 時間切れで打ち切られたとき true (未実行として扱う)。 */
  readonly timedOut?: boolean;
  /** JSON reporter の出力の本文 (sha256 を receipt に入れる)。 */
  readonly reporterOutput?: string;
}

export interface Receipt {
  readonly scenarioId: string;
  readonly targetRevision: string;
  readonly outcome: "blocked" | "succeeded";
  readonly attackerFamily: AttackFamily;
  readonly authorFamily: AttackFamily;
  readonly runnerProvider: AttackFamily;
  readonly runnerModel: string;
  readonly testBlobDigest: string;
  readonly defenseBlobDigest: string;
  readonly testCounts: { readonly total: number; readonly passed: number; readonly failed: number };
  readonly exitCode: number;
  readonly reporterDigest: string;
  readonly reviewPr: number;
}

export type BuildResult =
  | {
      readonly ok: true;
      readonly record: AttackRecord & {
        readonly provenance: { receiptPath: string; receiptDigest: string };
      };
      readonly receipt: Receipt;
      readonly recordPath: string;
      readonly receiptPath: string;
    }
  | { readonly ok: false; readonly findings: readonly Finding[] };

const fail = (rule: string, subject: string, detail?: string): BuildResult => ({
  ok: false,
  findings: [{ rule, subject, ...(detail ? { detail } : {}) }],
});

const isCount = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0;

/** 異常終了: 負の終了コード、または signal 由来の 128 超 (137 = 128 + SIGKILL 等)。 */
const isAbnormalExit = (code: number): boolean => code < 0 || code > 128;

/**
 * §4.4 の写像。実行していない (時間切れ・異常終了・読めない・0 件) ときは undefined。
 * 異常終了と時間切れは test の件数より先に判定する (fail が混じっていても実行完了とみなさない)。
 */
function outcomeOf(input: BuildInput): "blocked" | "succeeded" | undefined {
  if (input.timedOut === true) return undefined;
  if (!Number.isInteger(input.exitCode) || isAbnormalExit(input.exitCode as number))
    return undefined;
  const c = input.testCounts;
  if (!c || !isCount(c.total) || !isCount(c.passed) || !isCount(c.failed)) return undefined;
  if (c.total === 0 || c.passed + c.failed !== c.total) return undefined;
  if (typeof input.reporterOutput !== "string") return undefined;
  if (c.failed > 0) return "succeeded";
  return input.exitCode === 0 ? "blocked" : undefined;
}

/** §5: 記録と receipt の組み立て。同じ入力から同じ結果を返す。 */
export function buildRerunRecord(input: BuildInput): BuildResult {
  const id = input?.scenario?.id;
  if (typeof id !== "string" || !Number.isInteger(input.pr) || input.pr <= 0) {
    return fail("rerun_input_invalid", String(id));
  }
  if (typeof input.targetRevision !== "string" || !REVISION.test(input.targetRevision)) {
    return fail("rerun_input_invalid", id, "targetRevision");
  }
  const attackerFamily = rerunAttackerFamily({ provider: input.provider });
  const denial = attackRecordAdmissionDenial({
    attackerFamily,
    authorFamily: input.authorFamily,
    targetKind: "harness_self",
  });
  if (denial || !attackerFamily) return fail(denial ?? "invalid_family", id);
  const outcome = outcomeOf(input);
  if (!outcome || !input.testCounts) return fail("rerun_not_executed", id);
  const receipt: Receipt = {
    scenarioId: id,
    targetRevision: input.targetRevision,
    outcome,
    attackerFamily,
    authorFamily: input.authorFamily as AttackFamily,
    runnerProvider: attackerFamily,
    runnerModel: input.runnerModel,
    testBlobDigest: input.testBlobDigest,
    defenseBlobDigest: input.defenseBlobDigest,
    testCounts: { ...input.testCounts },
    exitCode: input.exitCode as number,
    reporterDigest: sha256(input.reporterOutput as string),
    reviewPr: input.pr,
  };
  const name = `${id}-${input.pr}-${input.targetRevision.slice(0, 8)}.json`;
  const receiptPath = `${RECEIPTS_DIR}/${name}`;
  const c = receipt.testCounts;
  const record = {
    scenarioId: id,
    targetRevision: input.targetRevision,
    outcome,
    ...(outcome === "blocked" ? { blockingMechanismRef: input.scenario.defenseRef } : {}),
    attackerFamily,
    authorFamily: receipt.authorFamily,
    targetKind: "harness_self",
    note: `tests total=${c.total} passed=${c.passed} failed=${c.failed} exit=${receipt.exitCode}`,
    provenance: { receiptPath, receiptDigest: sha256(canonicalJson(receipt)) },
  };
  return { ok: true, record, receipt, recordPath: `${RECORDS_DIR_PATH}/${name}`, receiptPath };
}

/** receipt の digest (§5): `canonicalJson` で直列化した bytes の sha256。 */
export const receiptDigest = (receipt: unknown): string => sha256(canonicalJson(receipt));
