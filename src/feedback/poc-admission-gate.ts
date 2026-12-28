/**
 * `runPrMerge` の PoC admission (issue #2470、L6 poc-merge-admission.md §6)。
 * port が無い・throw する・判定が deny のとき reason を返す。「分からない」を対象外にしない。
 */
import {
  evaluatePocMergeAdmission,
  type PocAdmissionFacts,
} from "../github/poc-merge-admission.ts";

export function pocAdmissionReasons(
  readFacts: ((pr: number) => PocAdmissionFacts) | undefined,
  pr: number,
): string[] {
  if (readFacts === undefined) return ["poc_admission_unavailable:port_missing"];
  try {
    return evaluatePocMergeAdmission(readFacts(pr)).reasons;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    // reason は `,` 区切りで連結するので、detail 内の `,` は別の reason に見えないよう置き換える。
    return [`poc_admission_unavailable:${detail.replaceAll(",", ";")}`];
  }
}

/** review の reason と PoC admission の reason の和集合を昇順・`,` 区切りで返す (L7 CANDIDATE-U-POCADM-020)。 */
export function unionReasons(poc: readonly string[], reasons: readonly string[]): string {
  return [...new Set([...reasons, ...poc])].sort().join(",");
}
