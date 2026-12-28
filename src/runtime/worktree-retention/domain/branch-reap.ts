/** reap 時の branch の扱い (L6 §6.2、L7 U-WTLIFE-054)。`git branch -d` は使わず update-ref で消す。 */

export type BranchReapDecision =
  | { readonly action: "delete"; readonly args: readonly string[] }
  | { readonly action: "keep"; readonly reason: string };

export function decideBranchReap(input: {
  readonly branch: string;
  readonly mergedClean: boolean;
  /** 判定時に読んだ先端 oid。 */
  readonly tipOid: string;
  /** 消す直前に読み直した先端 oid。 */
  readonly reReadTipOid: string;
  /** 読み直した先端が origin/main に含まれる (is-ancestor)。 */
  readonly tipInOriginMain: boolean;
}): BranchReapDecision {
  if (input.mergedClean !== true) return { action: "keep", reason: "not_merged_clean" };
  if (input.tipOid !== input.reReadTipOid) return { action: "keep", reason: "tip_moved" };
  if (input.tipInOriginMain !== true) return { action: "keep", reason: "tip_not_in_origin_main" };
  return {
    action: "delete",
    args: ["update-ref", "-d", `refs/heads/${input.branch}`, input.reReadTipOid],
  };
}
