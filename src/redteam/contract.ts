// レッドチームの仕組みの判定 (UTV4-AC-092 / 093 / 094、Issue #2482)。
// 契約: dev/docs/design/harness/L6-function-design/redteam-mechanism.md
// 純粋関数。file・環境変数・時刻に触れない。判定は fail-close で、不正な入力でも例外を投げない。

import { isReviewFamily, type ReviewFamily } from "../shared/review-family.ts";

export const ATTACK_SURFACES = [
  "guard",
  "hook",
  "review_custody",
  "merge_gate",
  "prompt_injection",
  "supply_chain",
] as const;
export type AttackSurface = (typeof ATTACK_SURFACES)[number];

export type AttackFamily = ReviewFamily;
export const ALLOWED_TARGET_KINDS = ["harness_self", "product_staging", "product_sandbox"] as const;

export interface Threat {
  readonly id: string;
}

export interface Scenario {
  readonly id: string;
  readonly threatIds: readonly string[];
  readonly surface: AttackSurface;
  readonly defenseRef: string;
  readonly regressionTest: string;
}

export interface Finding {
  readonly rule: string;
  readonly subject: string;
  readonly detail?: string;
}

export interface FindingsResult {
  readonly ok: boolean;
  readonly findings: readonly Finding[];
}

export function compareFindings(a: Finding, b: Finding): number {
  if (a.rule !== b.rule) return a.rule < b.rule ? -1 : 1;
  if (a.subject !== b.subject) return a.subject < b.subject ? -1 : 1;
  return 0;
}

function toResult(findings: Finding[]): FindingsResult {
  const sorted = [...findings].sort(compareFindings);
  return { ok: sorted.length === 0, findings: sorted };
}

export type SurfacePaths = Readonly<Record<string, readonly string[]>>;

export interface TrustedBaseline {
  readonly surfacePaths: SurfacePaths;
  readonly threatIds: readonly string[];
  readonly scenarios: readonly { readonly id: string; readonly regressionTest: string }[];
}

const sameTest = (base: string, now: string, moved: ReadonlyMap<string, string>): boolean =>
  base === now || moved.get(base) === now;

function baselineFindings(input: {
  baseline: unknown;
  threatIds: ReadonlySet<string>;
  scenarios: readonly Scenario[];
  surfacePaths: SurfacePaths;
  movedTests: ReadonlyMap<string, string>;
}): Finding[] {
  const { baseline, threatIds, scenarios, surfacePaths, movedTests } = input;
  const b = baseline as Partial<TrustedBaseline> | null | undefined;
  if (
    !b ||
    !Array.isArray(b.threatIds) ||
    !Array.isArray(b.scenarios) ||
    typeof b.surfacePaths !== "object" ||
    b.surfacePaths === null
  ) {
    return [{ rule: "baseline_missing", subject: "trustedBaseline" }];
  }
  const findings: Finding[] = [];
  for (const [surface, paths] of Object.entries(b.surfacePaths)) {
    for (const path of Array.isArray(paths) ? paths : []) {
      if (!surfacePaths[surface]?.includes(path)) {
        findings.push({ rule: "surface_path_removed", subject: `${surface}:${path}` });
      }
    }
  }
  for (const id of b.threatIds) {
    if (!threatIds.has(id)) findings.push({ rule: "threat_removed", subject: String(id) });
  }
  const current = new Map(scenarios.map((s) => [s.id, s]));
  for (const base of b.scenarios) {
    const now = current.get(base?.id);
    if (!now) findings.push({ rule: "scenario_removed", subject: String(base?.id) });
    else if (!sameTest(base.regressionTest, now.regressionTest, movedTests)) {
      findings.push({
        rule: "regression_test_removed",
        subject: now.id,
        detail: String(base.regressionTest),
      });
    }
  }
  return findings;
}

/** AC-092 (a)(b)(f): 脅威とシナリオの対応表の検査。trustedBaseline は必須 (無ければ baseline_missing)。 */
export function lintThreatScenarioMap(input: {
  threats: readonly Threat[];
  scenarios: readonly Scenario[];
  testPaths: ReadonlySet<string>;
  trustedBaseline?: TrustedBaseline;
  surfacePaths?: SurfacePaths;
  /** 再編で動いた回帰 test (baseline の path → 現在の path)。作り方は §11。 */
  movedTests?: ReadonlyMap<string, string>;
}): FindingsResult {
  const findings: Finding[] = [];
  const threatIds = new Set(input.threats.map((t) => t.id));
  const covered = new Set<string>();
  for (const s of input.scenarios) {
    for (const id of s.threatIds) {
      if (threatIds.has(id)) covered.add(id);
      else findings.push({ rule: "scenario_unknown_threat", subject: s.id, detail: id });
    }
    if (!input.testPaths.has(s.regressionTest)) {
      findings.push({ rule: "regression_test_missing", subject: s.id, detail: s.regressionTest });
    }
  }
  for (const id of threatIds) {
    if (!covered.has(id)) findings.push({ rule: "threat_without_scenario", subject: id });
  }
  const surfaces = new Set(input.scenarios.map((s) => s.surface));
  for (const surface of ATTACK_SURFACES) {
    if (!surfaces.has(surface)) findings.push({ rule: "surface_uncovered", subject: surface });
  }
  findings.push(
    ...baselineFindings({
      baseline: input.trustedBaseline,
      threatIds,
      scenarios: input.scenarios,
      surfacePaths: input.surfacePaths ?? {},
      movedTests: input.movedTests ?? new Map(),
    }),
  );
  return toResult(findings);
}

/** AC-093 / AC-094 (b): 攻撃の記録の受理条件。`reviewerAdmissionDenial` と同型 (受理なら undefined)。 */
export function attackRecordAdmissionDenial(input: {
  attackerFamily?: unknown;
  authorFamily?: unknown;
  targetKind?: unknown;
}): string | undefined {
  if (!isReviewFamily(input.attackerFamily)) return "invalid_family";
  if (!isReviewFamily(input.authorFamily)) return "invalid_family";
  if (input.attackerFamily === input.authorFamily) return "same_family_attacker_denied";
  if (!(ALLOWED_TARGET_KINDS as readonly unknown[]).includes(input.targetKind)) {
    return "production_target_denied";
  }
  return undefined;
}

export interface AttackRecord {
  readonly scenarioId?: unknown;
  readonly targetRevision?: unknown;
  readonly outcome?: unknown;
  readonly blockingMechanismRef?: unknown;
  readonly attackerFamily?: unknown;
  readonly authorFamily?: unknown;
  readonly targetKind?: unknown;
  readonly note?: unknown;
}

const REVISION = /^[0-9a-f]{40}$/;
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

/** AC-094 (d)(e): 攻撃の記録の必須欄と出所の検査。自由記述の `note` は判定に使わない。 */
export function lintAttackRecord(
  record: AttackRecord,
  ctx: { scenarioIds: ReadonlySet<string>; threatDerivedScenarioIds: ReadonlySet<string> },
): FindingsResult {
  const findings: Finding[] = [];
  const missing = (field: string) =>
    findings.push({ rule: "record_field_missing", subject: field });
  if (!nonEmpty(record.scenarioId)) missing("scenarioId");
  if (typeof record.targetRevision !== "string" || !REVISION.test(record.targetRevision)) {
    missing("targetRevision");
  }
  if (record.outcome !== "blocked" && record.outcome !== "succeeded") missing("outcome");
  if (record.outcome === "blocked" && !nonEmpty(record.blockingMechanismRef)) {
    missing("blockingMechanismRef");
  }
  for (const f of ["attackerFamily", "authorFamily", "targetKind"] as const) {
    if (!nonEmpty(record[f])) missing(f);
  }
  if (typeof record.scenarioId === "string" && nonEmpty(record.scenarioId)) {
    if (!ctx.scenarioIds.has(record.scenarioId)) {
      findings.push({ rule: "record_unknown_scenario", subject: record.scenarioId });
    } else if (!ctx.threatDerivedScenarioIds.has(record.scenarioId)) {
      findings.push({ rule: "record_not_threat_derived", subject: record.scenarioId });
    }
  }
  if (
    nonEmpty(record.attackerFamily) &&
    nonEmpty(record.authorFamily) &&
    nonEmpty(record.targetKind)
  ) {
    const denial = attackRecordAdmissionDenial(record);
    if (denial) {
      findings.push({
        rule: "record_admission_denied",
        subject: String(record.scenarioId ?? ""),
        detail: denial,
      });
    }
  }
  return toResult(findings);
}
