import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { codexModelSeriesOf } from "../shared/codex-model-series.ts";
import type { ReviewFamily } from "../shared/review-family.ts";
import {
  type AuthorModelDerivation,
  DELEGATION_REAP_REASON_UNCONFIRMED,
  DELEGATION_REAPED_SCHEMA,
  DELEGATION_RECORD_REASONS,
  type DelegationReaped,
  type DelegationReservation,
  delegationRecordDir,
  deriveAuthorModel,
  gitText,
  parseDelegationReservation,
} from "./delegation-record.ts";

/**
 * 委譲の予約の回収 (reap、§3.2.1) と、`live-dispatch` の author model 解決 (#2522)。
 * 導出 (`deriveAuthorModel`) 自体は file を書かない。回収は書く側の入口で行う。
 */

type Family = "codex" | "claude";

const HEX40 = /^[0-9a-f]{40}$/;

/** 既定の生存判定。EPERM は生きている扱い。 */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * 回収 (reap、§3.2.1)。期限後かつ owner が無い予約に、終了未確認の `.reaped` (tombstone) を排他で作る (headAtReap は現在の HEAD)。
 * 失敗した予約は未回収のまま残す (fail-close)。`.reserved` は消さない。
 */
export function reapDelegationRecords(input: {
  readonly repoRoot: string;
  readonly headNow: string | null;
  readonly now: Date;
  readonly alive?: (pid: number) => boolean;
}): void {
  const directory = delegationRecordDir(input.repoRoot);
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  const present = new Set(names);
  const alive = input.alive ?? processAlive;
  const host = hostname();
  for (const name of names) {
    if (!name.endsWith(".reserved")) continue;
    const recordId = name.slice(0, -".reserved".length);
    if (["json", "abandoned", "reaped"].some((ext) => present.has(`${recordId}.${ext}`))) continue;
    let reservation: DelegationReservation | undefined;
    try {
      reservation = parseDelegationReservation(readFileSync(join(directory, name), "utf8"));
    } catch {
      continue;
    }
    if (!reservation || reservation.recordId !== recordId) continue;
    const expired = input.now.getTime() >= Date.parse(reservation.deadlineAt);
    const ownerGone = reservation.ownerHost !== host || !alive(reservation.ownerPid);
    if (!expired || !ownerGone) continue;
    const marker: DelegationReaped = {
      schemaVersion: DELEGATION_REAPED_SCHEMA,
      recordId,
      headAtReap: input.headNow,
      reapedAt: input.now.toISOString(),
      // 親の消失と期限だけの回収は子の終了の証拠ではない。終了未確認として残し、範囲は閉じない。
      reapReason: DELEGATION_REAP_REASON_UNCONFIRMED,
    };
    try {
      writeFileSync(join(directory, `${recordId}.reaped`), `${JSON.stringify(marker, null, 2)}\n`, {
        flag: "wx",
      });
    } catch {
      // 回収に失敗した予約は未回収のまま fail-close を保つ。
    }
  }
}

/** 現在の HEAD (40 hex)。読めなければ null。 */
export function currentHead(repoRoot: string): string | null {
  const head = gitText(repoRoot, ["rev-parse", "HEAD"]);
  return head !== null && HEX40.test(head) ? head : null;
}

/**
 * `live-dispatch` の author model。回収を行ってから導出する。導出値が正本で、申告値 (任意) は照合にだけ使う。
 * 申告値が導出値と違えば拒否する。
 */
export function resolveDispatchAuthorModel(input: {
  readonly repoRoot: string;
  readonly authorFamily: Family;
  readonly exactHead: string;
  readonly declared?: string;
}): AuthorModelDerivation {
  reapDelegationRecords({
    repoRoot: input.repoRoot,
    headNow: currentHead(input.repoRoot),
    now: new Date(),
  });
  const derived = deriveAuthorModel(input);
  if (!derived.ok) return derived;
  const seriesKey = (model: string) => codexModelSeriesOf(model) ?? model;
  if (input.declared !== undefined && seriesKey(input.declared) !== seriesKey(derived.model)) {
    return { ok: false, reason: DELEGATION_RECORD_REASONS.mismatch };
  }
  return derived;
}

/**
 * author model は委譲の記録から導く。GUI の会話が書いた PR には記録が無いので、申告も無ければ author
 * model の無い依頼を出し、GUI の会話が `review submit` で判定を出せるようにする (#2274)。申告があるのに
 * 記録が無ければ照合できないので拒否する。`live-consume` は author model の無い依頼を拒否する。
 */
export function dispatchAuthorModel(input: {
  readonly repoRoot: string;
  readonly authorFamily: ReviewFamily;
  readonly exactHead: string;
  readonly declared?: string;
}):
  | { readonly ok: true; readonly model?: string }
  | { readonly ok: false; readonly reason: string } {
  const { authorFamily } = input;
  if (authorFamily === "gemini") return { ok: true };
  const derived = resolveDispatchAuthorModel({ ...input, authorFamily });
  const unrecorded = !derived.ok && derived.reason === DELEGATION_RECORD_REASONS.missing;
  return unrecorded && input.declared === undefined ? { ok: true } : derived;
}
