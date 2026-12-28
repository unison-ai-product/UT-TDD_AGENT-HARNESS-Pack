/**
 * 自動 purge の純粋判定 (L6 worktree-lifecycle §6.2 / §6.3、L7 U-WTLIFE-052(g)/060/061/062)。
 * 観測済みの事実だけを受け取り、I/O はしない。観測できない・分類できないものは削除しない。
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const PURGE_AFTER_MS = 14 * DAY_MS;

export interface ContentEvidence {
  readonly trackedDigest: string;
  readonly untrackedDigest: string;
  readonly indexTreeOid: string;
}

export interface TrashFacts {
  readonly mergedClean: boolean;
  readonly movedAt: string;
  readonly latestMtime: string | "unreadable";
  readonly lease:
    | { readonly state: "absent" }
    | { readonly state: "valid"; readonly pidAlive: boolean }
    | { readonly state: "invalid" };
  /** meta.json の content_evidence (reap 時)。 */
  readonly stored: ContentEvidence;
  /** trash の中でいま再計算した値。 */
  readonly current: ContentEvidence;
  /** reap 後に assume-unchanged / skip-worktree の flag が現れたか (L6 §6.3(c))。観測できなければ true。 */
  readonly flagsAppearedAfterReap: boolean;
}

export type PurgeDenyReason =
  | "not_due"
  | "confirmation_required"
  | "time_unreadable"
  | "lease_alive"
  | "lease_invalid"
  | "modified_after_move"
  | "content_changed";

export type PurgeResult =
  | { readonly allow: true }
  | { readonly allow: false; readonly reason: PurgeDenyReason; readonly needsConfirmation?: true };

const deny = (reason: PurgeDenyReason, needsConfirmation = false): PurgeResult =>
  needsConfirmation ? { allow: false, reason, needsConfirmation: true } : { allow: false, reason };

function sameEvidence(a: ContentEvidence, b: ContentEvidence): boolean {
  return (
    a.trackedDigest === b.trackedDigest &&
    a.untrackedDigest === b.untrackedDigest &&
    a.indexTreeOid === b.indexTreeOid
  );
}

export function evaluateAutoPurge(facts: TrashFacts, now: string): PurgeResult {
  const nowMs = Date.parse(now);
  const movedMs = Date.parse(facts.movedAt);
  if (!Number.isFinite(nowMs) || !Number.isFinite(movedMs)) return deny("time_unreadable");
  if (nowMs - movedMs < PURGE_AFTER_MS) return deny("not_due");
  // merged_clean が真でなければ自動では消さない (14 日経過でも「purge 要確認」へ回す)。
  if (facts.mergedClean !== true) return deny("confirmation_required", true);

  if (facts.lease.state === "invalid") return deny("lease_invalid");
  if (facts.lease.state === "valid" && facts.lease.pidAlive) return deny("lease_alive");

  if (facts.latestMtime === "unreadable") return deny("time_unreadable");
  const mtimeMs = Date.parse(facts.latestMtime);
  if (!Number.isFinite(mtimeMs)) return deny("time_unreadable");
  if (mtimeMs > movedMs) return deny("modified_after_move");

  // mtime は偽装できるので、実 byte の再検査を必ず通す。
  if (!sameEvidence(facts.stored, facts.current)) return deny("content_changed", true);
  // flag だけの変更は digest / index tree を変えないので、現在の flag 状態を別に拒否する (L6 §6.3(c))。
  if (facts.flagsAppearedAfterReap !== false) return deny("content_changed", true);
  return { allow: true };
}

function statusPaths(statusPorcelain: string): string[] {
  return statusPorcelain
    .split(/\r?\n/u)
    .filter((line) => line.trim() !== "")
    .map((line) => line.slice(3));
}

/** `git ls-files -v` の `H` (通常の追跡) 以外の tag は、隠れた変更として数える (allowlist)。 */
function hiddenPaths(lsFilesV: string): string[] {
  return lsFilesV
    .split(/\r?\n/u)
    .filter((line) => line.trim() !== "")
    .filter((line) => !line.startsWith("H "))
    .map((line) => line.slice(2));
}

export function deriveMergedClean(input: {
  readonly headInOriginMain: boolean;
  readonly statusPorcelain: string;
  readonly lsFilesV: string;
  /** 実 byte・index tree・非 ignored 集合が HEAD と一致したかの観測結果 (L6 §6.2(4))。観測不能は false。 */
  readonly contentEqualsHead: boolean;
}): { mergedClean: boolean; dirtyFileCount: number } {
  const dirty = new Set([...statusPaths(input.statusPorcelain), ...hiddenPaths(input.lsFilesV)]);
  return {
    mergedClean:
      input.headInOriginMain === true && input.contentEqualsHead === true && dirty.size === 0,
    dirtyFileCount: dirty.size,
  };
}
