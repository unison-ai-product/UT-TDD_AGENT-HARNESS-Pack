/**
 * git 呼び出しの時間上限と timeout 判定 (Issue #2191)。
 * feedback と lint の両層から参照するため、どちらにも依存しない shared に置く (module-cycle 回避)。
 */

/** git の外部通信・重い処理ごとの待機時間 (ミリ秒)。 */
export const GIT_TIMEOUT_MS = {
  fetch: 120_000,
  worktreeAdd: 300_000,
  /** Windows では数千 file の worktree remove が 60 秒を超える (#2892 / #2889 実測 85 秒)。 */
  worktreeRemove: 240_000,
  mergeTree: 60_000,
  commitTree: 60_000,
  /** rev-parse / merge-base / diff / prune など、手元だけで終わる呼び出し。 */
  local: 60_000,
} as const;

/** execFileSync が timeout で子を打ち切ったときの error か。 */
export function isGitTimeout(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, killed, signal } = error as { code?: unknown; killed?: unknown; signal?: unknown };
  return code === "ETIMEDOUT" || (killed === true && typeof signal === "string");
}

/** timeout なら `git_timeout:<step>` の Error に置き換えて投げ、それ以外は元の error を投げ直す。 */
export function rethrowGitTimeout(error: unknown, step: string): never {
  if (isGitTimeout(error)) throw new Error(`git_timeout:${step}`);
  throw error;
}
