// レッドチームの release gate・PR 再実行・L7 の欄の検査 (UTV4-AC-092 / 094、Issue #2482)。
import type { AttackRecord, Finding, Scenario, SurfacePaths } from "./contract.ts";

export interface Resolution {
  readonly scenarioId: string;
  /** 解決する成功の記録の targetRevision。成功 1 件ごとに 1 つの resolution を要る。 */
  readonly successRevision: string;
  readonly mechanismRef: string;
  readonly regressionTest: string;
}

/** lint 済みの記録。型が崩れたものは gate が record_invalid として拒否する。 */
export type GateRecord = AttackRecord;

export interface ReleaseGateResult {
  readonly ok: boolean;
  readonly reasons: readonly { rule: string; subject: string }[];
}

const filled = (v: unknown): boolean => typeof v === "string" && v.trim().length > 0;
const REVISION = /^[0-9a-f]{40}$/;

function sortReasons(reasons: { rule: string; subject: string }[]): ReleaseGateResult {
  reasons.sort((a, b) => (a.rule + a.subject < b.rule + b.subject ? -1 : 1));
  return { ok: reasons.length === 0, reasons };
}

function validResolution(res: Resolution | undefined, testPaths: ReadonlySet<string>): boolean {
  return (
    !!res &&
    filled(res.mechanismRef) &&
    filled(res.regressionTest) &&
    testPaths.has(res.regressionTest)
  );
}

/**
 * AC-092 (c)(d) / AC-094 (a)。records は lint 済み (受理できるもの) を渡す。
 * 記録の新しさは使わない。succeeded の記録 1 件ごとに (scenarioId, successRevision) が一致する
 * 有効な resolution を要求し、後続の blocked では解決しない。
 */
export function evaluateRedTeamReleaseGate(input: {
  scenarios: readonly Scenario[];
  records: readonly GateRecord[];
  resolutions: readonly Resolution[];
  highImpactProduct: boolean;
  testPaths: ReadonlySet<string>;
}): ReleaseGateResult {
  const reasons: { rule: string; subject: string }[] = [];
  const known = new Set(input.scenarios.map((s) => s.id));
  const resolved = new Map(
    input.resolutions.map((x) => [`${x.scenarioId}@${x.successRevision}`, x]),
  );
  const seen = new Set<string>();
  for (const r of input.records) {
    const id = r?.scenarioId;
    if (
      typeof id !== "string" ||
      !known.has(id) ||
      typeof r.targetRevision !== "string" ||
      !REVISION.test(r.targetRevision) ||
      (r.outcome !== "blocked" && r.outcome !== "succeeded")
    ) {
      reasons.push({ rule: "record_invalid", subject: String(id) });
      continue;
    }
    if (r.outcome !== "succeeded") continue;
    const key = `${id}@${r.targetRevision}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const res = resolved.get(key);
    if (!res) reasons.push({ rule: "unresolved_success", subject: key });
    else if (!validResolution(res, input.testPaths)) {
      reasons.push({ rule: "resolution_without_mechanism", subject: key });
    }
  }
  if (input.highImpactProduct && input.records.length === 0) {
    reasons.push({ rule: "attack_verification_missing", subject: "product" });
  }
  return sortReasons(reasons);
}

export const GATED_SURFACES = ["guard", "hook", "review_custody", "merge_gate"] as const;

const pathHits = (p: string, entries: readonly string[]): boolean =>
  entries.some((e) => (e.endsWith("/") ? p.startsWith(e) : p === e));

/**
 * AC-092 (e): guard・hook・review custody・merge gate を変える PR は、その面の全シナリオの再実行が要る。
 * surfacePaths は必須 (面の path の一覧。`/` 終わりは dir)。欠落は surface_paths_missing で拒否する。
 */
export function prRerunDenial(input: {
  changedPaths: readonly string[];
  rerunScenarioIds: readonly string[];
  scenarios: readonly Scenario[];
  surfacePaths?: SurfacePaths;
}): { ok: boolean; missing: readonly string[]; findings: readonly Finding[] } {
  const findings: Finding[] = [];
  const surfacePaths = input.surfacePaths ?? {};
  for (const surface of GATED_SURFACES) {
    if (!Array.isArray(surfacePaths[surface]) || surfacePaths[surface].length === 0) {
      findings.push({ rule: "surface_paths_missing", subject: surface });
    }
  }
  const touched = new Set<string>();
  for (const s of input.scenarios) {
    if (!(GATED_SURFACES as readonly string[]).includes(s.surface)) continue;
    const entries = [...(surfacePaths[s.surface] ?? []), s.defenseRef];
    if (input.changedPaths.some((p) => pathHits(p, entries) || p === s.defenseRef)) {
      touched.add(s.surface);
    }
  }
  const rerun = new Set(input.rerunScenarioIds);
  const missing = input.scenarios
    .filter((s) => touched.has(s.surface) && !rerun.has(s.id))
    .map((s) => s.id)
    .sort();
  for (const id of missing) findings.push({ rule: "scenario_rerun_missing", subject: id });
  return { ok: findings.length === 0, missing, findings };
}

const VERIFICATION_ITEMS: readonly { name: string; re: RegExp }[] = [
  { name: "DAST", re: /\bDAST\b/i },
  { name: "fuzz", re: /fuzz/i },
  { name: "pentest", re: /pentest|ペネトレーション/i },
];

/** AC-094 (c): L7 の検証工程の DAST・fuzz・ペネトレーションテストの欄。見出しまたは表の行に現れること。 */
export function lintAttackVerificationSection(text: string): {
  ok: boolean;
  missing: readonly string[];
} {
  const lines = text.split(/\r?\n/).filter((l) => /^\s*(#{1,6}\s|\|)/.test(l));
  const missing = VERIFICATION_ITEMS.filter((it) => !lines.some((l) => it.re.test(l))).map(
    (it) => it.name,
  );
  return { ok: missing.length === 0, missing };
}
