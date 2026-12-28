/** 1 run の件数上限 (L6 §6 S8、L7 U-WTLIFE-009)。reap と purge に別々に適用する。 */

export const DEFAULT_RUN_LIMIT = 20;

export interface RunTargets<R, P> {
  readonly reap: readonly R[];
  readonly purge: readonly P[];
}

export interface RunPlan<R, P> {
  readonly run: RunTargets<R, P>;
  readonly deferred: RunTargets<R, P>;
}

export function planRun<R, P>(
  targets: RunTargets<R, P>,
  config: { readonly limit?: number } = {},
): RunPlan<R, P> {
  const limit = config.limit ?? DEFAULT_RUN_LIMIT;
  // 不正な上限は 0 件 (何も実行しない) に倒す。
  const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 0;
  return {
    run: {
      reap: targets.reap.slice(0, safeLimit),
      purge: targets.purge.slice(0, safeLimit),
    },
    deferred: {
      reap: targets.reap.slice(safeLimit),
      purge: targets.purge.slice(safeLimit),
    },
  };
}
