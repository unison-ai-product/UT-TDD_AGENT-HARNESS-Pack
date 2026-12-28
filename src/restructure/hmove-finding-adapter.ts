import type { HMoveFinding } from "./hmove-doctor-check.ts";

/** isolated checkout の doctor 実行結果の 1 件 (検査名と、その検査が出した違反 1 件の文字列)。 */
export interface HMoveRawDoctorFinding {
  check: string;
  message: string;
}

/** 移動表と T0 から独立に導いた、移動後の target と対応する source の組。 */
export interface HMoveTargetCandidate {
  targetPath: string;
  sourcePath: string;
}

export type HMoveAdaptResult =
  | { ok: true; findings: HMoveFinding[] }
  | {
      ok: false;
      code: "basename_target_missing" | "basename_target_ambiguous" | "unparseable_naming_finding";
      subject: string;
    };

export const NAMING_CHECK = "test-design-naming";
/** 配布後 compiler の責務 (#2848)。検査 4 に混入した場合は kind=compiler として区別する。 */
export const HMOVE_COMPILER_CHECKS: ReadonlySet<string> = new Set(["layer-gate-transition"]);
const LAYER_UNCOVERED = /^tdn\.layer_uncovered:(L\d+)$/;
const TDN_CODE = /^(tdn\.[a-z_]+)(?::|$)/;
const BASENAME_FINDING = /^([^/\\:\s]+\.md):\s/;

/** 非 naming finding の同一性。検査名だけに潰すと別の違反が相殺されるため、正規化した message を含める。 */
function identity(code: string, message: string): string {
  return `${code}: ${message.trim().replace(/\s+/g, " ")}`;
}

function basenameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function restoreNaming(
  basename: string,
  candidates: readonly HMoveTargetCandidate[],
): HMoveAdaptResult {
  const byTarget = new Map<string, HMoveTargetCandidate>();
  for (const candidate of candidates) {
    if (basenameOf(candidate.targetPath) === basename)
      byTarget.set(candidate.targetPath, candidate);
  }
  if (byTarget.size === 0) return { ok: false, code: "basename_target_missing", subject: basename };
  if (byTarget.size > 1) return { ok: false, code: "basename_target_ambiguous", subject: basename };
  const [only] = [...byTarget.values()];
  return {
    ok: true,
    findings: [
      { kind: "test-design-naming", targetPath: only.targetPath, sourcePath: only.sourcePath },
    ],
  };
}

/**
 * doctor の生の finding を HMoveFinding へ正規化する (#2323 / 094)。
 * naming の finding は basename しか持たないため、独立導出した target 候補がちょうど 1 件のときだけ
 * full path へ復元する。0 件または複数件は推測せず型付きで拒否する。naming 以外の finding は
 * 件数を保ったまま kind=other / compiler の code へ写し、naming の例外には混ぜない。
 */
export function adaptHMoveDoctorFindings(
  raw: readonly HMoveRawDoctorFinding[],
  candidates: readonly HMoveTargetCandidate[],
): HMoveAdaptResult {
  const findings: HMoveFinding[] = [];
  for (const item of raw) {
    if (HMOVE_COMPILER_CHECKS.has(item.check)) {
      findings.push({ kind: "compiler", code: identity(item.check, item.message) });
      continue;
    }
    if (item.check !== NAMING_CHECK) {
      findings.push({ kind: "other", code: identity(item.check, item.message) });
      continue;
    }
    const layer = item.message.match(LAYER_UNCOVERED);
    if (layer) {
      findings.push({ kind: "tdn.layer_uncovered", targetLayer: layer[1] });
      continue;
    }
    const named = item.message.match(BASENAME_FINDING);
    if (named) {
      const restored = restoreNaming(named[1], candidates);
      if (!restored.ok) return restored;
      findings.push(...restored.findings);
      continue;
    }
    const tdn = item.message.match(TDN_CODE);
    if (!tdn) return { ok: false, code: "unparseable_naming_finding", subject: item.message };
    findings.push({ kind: "other", code: identity(item.check, item.message) });
  }
  return { ok: true, findings };
}
