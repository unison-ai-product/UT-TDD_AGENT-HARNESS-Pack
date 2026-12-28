import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { boundedGit } from "../lint/bounded-git.ts";
import { codexModelSeriesOf, newestCodexModelId } from "../shared/codex-model-series.ts";
import { authorModelDenial } from "./author-model.ts";

/**
 * 委譲 (`ut-tdd claude|codex --execute`) の audit record と、そこからの author model の導出 (#2522)。
 * 記録が無い・曖昧・壊れている・model 不明は、すべて拒否する (fail-close)。
 * 設計: dev/docs/design/harness/L6-function-design/author-model-delegation-record.md §3。
 */
export const DELEGATION_RECORD_SCHEMA = "ut-tdd.delegation-record/v1";
export const DELEGATION_RESERVATION_SCHEMA = "ut-tdd.delegation-reservation/v1";
export const DELEGATION_ABANDONED_SCHEMA = "ut-tdd.delegation-abandoned/v1";
export const DELEGATION_REAPED_SCHEMA = "ut-tdd.delegation-reaped/v1";

/** 子プロセスの最大実行時間。spawn の timeout として渡し、予約の deadlineAt の根拠にする。 */
export const DELEGATION_CHILD_TIMEOUT_MS = 30 * 60 * 1000;

export const DELEGATION_RECORD_REASONS = {
  missing: "review_author_model_record_missing",
  invalid: "review_author_model_record_invalid",
  ambiguous: "review_author_model_record_ambiguous",
  mismatch: "review_author_model_record_mismatch",
  reserveFailed: "delegation_record_reserve_failed",
  commitFailed: "delegation_record_commit_failed",
  notStarted: "delegation_child_not_started",
  abandonFailed: "delegation_record_abandon_failed",
  unconfirmed: "review_author_model_record_unconfirmed",
} as const;

/** 回収の理由。現在は 1 つだけで、親の消失と期限の経過だけで回収した (子の終了は未確認) ことを表す (L6 §3.2.1)。 */
export const DELEGATION_REAP_REASON_UNCONFIRMED = "owner_dead_deadline_passed";

/** git の出力 (trim 済み)。実行できない・時間切れは null (呼び出し側が fail-close で扱う)。 */
export function gitText(repoRoot: string, args: readonly string[]): string | null {
  try {
    return boundedGit(repoRoot, args, "delegation-record")?.trim() ?? null;
  } catch {
    return null;
  }
}

type Family = "codex" | "claude";

const RECORD_KEYS = [
  "schemaVersion",
  "recordId",
  "provider",
  "role",
  "model",
  "reviewLane",
  "headAtStart",
  "headAtEnd",
  "startedAt",
  "completedAt",
  "exitCode",
] as const;

const RESERVATION_KEYS = [
  "schemaVersion",
  "recordId",
  "provider",
  "reviewLane",
  "model",
  "headAtStart",
  "startedAt",
  "deadlineAt",
  "ownerPid",
  "ownerHost",
] as const;

const ABANDONED_KEYS = ["schemaVersion", "recordId", "abandonedAt"] as const;
const REAPED_KEYS = ["schemaVersion", "recordId", "headAtReap", "reapedAt", "reapReason"] as const;

export interface DelegationRecord {
  readonly schemaVersion: typeof DELEGATION_RECORD_SCHEMA;
  readonly recordId: string;
  readonly provider: Family;
  readonly role: string;
  readonly model: string | null;
  readonly reviewLane: boolean;
  readonly headAtStart: string | null;
  readonly headAtEnd: string | null;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly exitCode: number | null;
}

/** 起動前に書く予約。model は起動前に解決した値 (解決できなければ null)。 */
export interface DelegationReservation {
  readonly schemaVersion: typeof DELEGATION_RESERVATION_SCHEMA;
  readonly recordId: string;
  readonly provider: Family;
  readonly reviewLane: boolean;
  readonly model: string | null;
  readonly headAtStart: string | null;
  readonly startedAt: string;
  readonly deadlineAt: string;
  readonly ownerPid: number;
  readonly ownerHost: string;
}

export interface DelegationReaped {
  readonly schemaVersion: typeof DELEGATION_REAPED_SCHEMA;
  readonly recordId: string;
  readonly headAtReap: string | null;
  readonly reapedAt: string;
  readonly reapReason: typeof DELEGATION_REAP_REASON_UNCONFIRMED;
}

/** 記録本文 (schemaVersion と recordId を除く)。 */
export type DelegationRecordBody = Omit<DelegationRecord, "schemaVersion" | "recordId">;

export interface DelegationRecordReservation {
  readonly recordId: string;
  readonly directory: string;
}

export type DelegationRecordStep =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export function delegationRecordDir(repoRoot: string): string {
  return join(repoRoot, ".ut-tdd", "delegation", "records");
}

/**
 * 子プロセスを起動する前の確保 (reserve)。records dir を作り `<recordId>.reserved` を排他で作る。
 * 失敗したら起動してはならない。
 */
export function reserveDelegationRecord(input: {
  readonly repoRoot: string;
  readonly provider: Family;
  readonly reviewLane: boolean;
  readonly model: string | null;
  readonly headAtStart: string | null;
  readonly startedAt: string;
}):
  | { readonly ok: true; readonly reservation: DelegationRecordReservation }
  | { readonly ok: false; readonly reason: string } {
  const stamp = input.startedAt.replace(/[^0-9]/g, "");
  const recordId = `${input.provider}-${stamp}-${randomBytes(4).toString("hex")}`;
  const directory = delegationRecordDir(input.repoRoot);
  const reservation: DelegationReservation = {
    schemaVersion: DELEGATION_RESERVATION_SCHEMA,
    recordId,
    provider: input.provider,
    reviewLane: input.reviewLane,
    model: input.model,
    headAtStart: input.headAtStart,
    startedAt: input.startedAt,
    deadlineAt: new Date(Date.parse(input.startedAt) + DELEGATION_CHILD_TIMEOUT_MS).toISOString(),
    ownerPid: process.pid,
    ownerHost: hostname(),
  };
  try {
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, `${recordId}.reserved`),
      `${JSON.stringify(reservation, null, 2)}\n`,
      {
        flag: "wx",
      },
    );
  } catch {
    return { ok: false, reason: DELEGATION_RECORD_REASONS.reserveFailed };
  }
  return { ok: true, reservation: { recordId, directory } };
}

/**
 * 子プロセスの終了後の確定 (commit)。record を `.json.tmp` に書き、`.json` を排他で公開する (link)。
 * 成功したら `.tmp` と `.reserved` を消す。失敗したら `.json` を残さず、`.reserved` は証跡として残す。
 */
export function commitDelegationRecord(
  reservation: DelegationRecordReservation,
  body: DelegationRecordBody,
): DelegationRecordStep {
  const jsonPath = join(reservation.directory, `${reservation.recordId}.json`);
  const tmpPath = `${jsonPath}.tmp`;
  const record: DelegationRecord = {
    schemaVersion: DELEGATION_RECORD_SCHEMA,
    recordId: reservation.recordId,
    ...body,
  };
  try {
    writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
    linkSync(tmpPath, jsonPath);
  } catch (error) {
    removeQuietly(tmpPath);
    // EEXIST は他者の file の可能性があるので消さない。それ以外は途中の .json を消す。
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") removeQuietly(jsonPath);
    return { ok: false, reason: DELEGATION_RECORD_REASONS.commitFailed };
  }
  removeQuietly(tmpPath);
  removeQuietly(join(reservation.directory, `${reservation.recordId}.reserved`));
  return { ok: true };
}

/** 子プロセスが起動に至らなかった予約を解決する (`<recordId>.abandoned` を排他で作る)。 */
export function abandonDelegationRecord(
  reservation: DelegationRecordReservation,
): DelegationRecordStep {
  const body = {
    schemaVersion: DELEGATION_ABANDONED_SCHEMA,
    recordId: reservation.recordId,
    abandonedAt: new Date().toISOString(),
  };
  try {
    writeFileSync(
      join(reservation.directory, `${reservation.recordId}.abandoned`),
      `${JSON.stringify(body, null, 2)}\n`,
      { flag: "wx" },
    );
  } catch {
    return { ok: false, reason: DELEGATION_RECORD_REASONS.abandonFailed };
  }
  return { ok: true };
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // 無ければ消すものは無い。残った .tmp は導出が読まない。
  }
}

/** reserve と commit を続けて行う (テスト fixture 向け)。失敗は例外にする。 */
export function writeDelegationRecord(
  input: DelegationRecordBody & { readonly repoRoot: string },
): DelegationRecord {
  const { repoRoot, ...body } = input;
  const reserved = reserveDelegationRecord({
    repoRoot,
    provider: body.provider,
    reviewLane: body.reviewLane,
    model: body.model,
    headAtStart: body.headAtStart,
    startedAt: body.startedAt,
  });
  if (!reserved.ok) throw new Error(reserved.reason);
  const step = commitDelegationRecord(reserved.reservation, body);
  if (!step.ok) throw new Error(step.reason);
  return {
    schemaVersion: DELEGATION_RECORD_SCHEMA,
    recordId: reserved.reservation.recordId,
    ...body,
  };
}

const HEX40 = /^[0-9a-f]{40}$/;

function isNullableHex(value: unknown): boolean {
  return value === null || (typeof value === "string" && HEX40.test(value));
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).sort().join(",") === [...keys].sort().join(",");
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/** exact keys と型を検査する。読めない・余分な key を持つ record は受理しない。 */
export function parseDelegationRecord(text: string): DelegationRecord | undefined {
  const record = parseJsonObject(text);
  if (!record || !hasExactKeys(record, RECORD_KEYS)) return undefined;
  if (record.schemaVersion !== DELEGATION_RECORD_SCHEMA) return undefined;
  if (typeof record.recordId !== "string" || record.recordId.length === 0) return undefined;
  if (record.provider !== "codex" && record.provider !== "claude") return undefined;
  if (typeof record.role !== "string") return undefined;
  if (record.model !== null && typeof record.model !== "string") return undefined;
  if (typeof record.reviewLane !== "boolean") return undefined;
  if (!isNullableHex(record.headAtStart) || !isNullableHex(record.headAtEnd)) return undefined;
  if (typeof record.startedAt !== "string" || typeof record.completedAt !== "string")
    return undefined;
  if (record.exitCode !== null && typeof record.exitCode !== "number") return undefined;
  return record as unknown as DelegationRecord;
}

/** `.reserved` の exact keys と型を検査する。読めなければ undefined。 */
export function parseDelegationReservation(text: string): DelegationReservation | undefined {
  const reservation = parseJsonObject(text);
  if (!reservation || !hasExactKeys(reservation, RESERVATION_KEYS)) return undefined;
  if (reservation.schemaVersion !== DELEGATION_RESERVATION_SCHEMA) return undefined;
  if (typeof reservation.recordId !== "string" || reservation.recordId.length === 0)
    return undefined;
  if (reservation.provider !== "codex" && reservation.provider !== "claude") return undefined;
  if (typeof reservation.reviewLane !== "boolean") return undefined;
  if (reservation.model !== null && typeof reservation.model !== "string") return undefined;
  if (!isNullableHex(reservation.headAtStart)) return undefined;
  if (typeof reservation.startedAt !== "string" || typeof reservation.deadlineAt !== "string")
    return undefined;
  if (typeof reservation.ownerPid !== "number" || typeof reservation.ownerHost !== "string")
    return undefined;
  return reservation as unknown as DelegationReservation;
}

/** `.abandoned` / `.reaped` の exact keys と書式を検査する。file 名の recordId と一致しなければ不正。 */
function parseMarker(input: {
  readonly text: string;
  readonly recordId: string;
  readonly schema: string;
  readonly keys: readonly string[];
}): Record<string, unknown> | undefined {
  const marker = parseJsonObject(input.text);
  if (!marker || !hasExactKeys(marker, input.keys)) return undefined;
  if (marker.schemaVersion !== input.schema || marker.recordId !== input.recordId) return undefined;
  return marker;
}

export type AuthorModelDerivation =
  | { readonly ok: true; readonly model: string }
  | { readonly ok: false; readonly reason: string };

/**
 * 祖先判定。`ancestor` が `descendant` の祖先 (同じ commit を含む) なら true、違えば false、判定できなければ undefined。
 * undefined の扱いは呼び出し側が fail-close で決める。
 */
export type AncestryCheck = (ancestor: string, descendant: string) => boolean | undefined;

export function gitAncestryCheck(repoRoot: string): AncestryCheck {
  // `ancestor` が `descendant` の祖先なら merge-base はその commit 自身になる。
  return (ancestor, descendant) => {
    const base = gitText(repoRoot, ["merge-base", ancestor, descendant]);
    if (base === null || !HEX40.test(base)) return undefined;
    return base === ancestor;
  };
}

const RECORD_KINDS = [".json", ".reserved", ".abandoned", ".reaped"] as const;

/** 導出の本体 (§3.2)。file を書かない。 */
export function deriveAuthorModel(input: {
  readonly repoRoot: string;
  readonly authorFamily: Family;
  readonly exactHead: string;
  readonly isAncestor?: AncestryCheck;
}): AuthorModelDerivation {
  const directory = delegationRecordDir(input.repoRoot);
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return { ok: false, reason: DELEGATION_RECORD_REASONS.missing };
  }
  const loaded = loadRecordFiles(directory, names);
  if (!loaded.ok) return { ok: false, reason: DELEGATION_RECORD_REASONS.invalid };
  const { records, reservations, reaped } = loaded;
  const present = new Set(names);
  const head = input.exactHead.toLowerCase();
  const isAncestor = input.isAncestor ?? gitAncestryCheck(input.repoRoot);
  if (
    hasUnconfirmedTombstone({
      reservations,
      reaped,
      present,
      family: input.authorFamily,
      head,
      isAncestor,
    })
  )
    return { ok: false, reason: DELEGATION_RECORD_REASONS.unconfirmed };
  const candidates: Array<string | null> = [];
  for (const record of records) {
    if (record.provider !== input.authorFamily || record.reviewLane) continue;
    if (record.headAtStart !== head && record.headAtEnd !== head) continue;
    candidates.push(record.model);
  }
  for (const reservation of reservations) {
    if (
      present.has(`${reservation.recordId}.json`) ||
      present.has(`${reservation.recordId}.abandoned`)
    )
      continue;
    if (reservation.provider !== input.authorFamily || reservation.reviewLane) continue;
    if (!reservationInRange({ reservation, head, isAncestor })) continue;
    candidates.push(reservation.model);
  }
  if (candidates.length === 0) return { ok: false, reason: DELEGATION_RECORD_REASONS.missing };
  if (candidates.some((model) => model === null))
    return { ok: false, reason: DELEGATION_RECORD_REASONS.invalid };
  const models = [...new Set(candidates as string[])];
  // 同じ系列の世代違いは 1 つの著者とし、版が最大の ID を採る (#2939 L6 §5)。
  if (new Set(models.map((m) => codexModelSeriesOf(m) ?? m)).size > 1)
    return { ok: false, reason: DELEGATION_RECORD_REASONS.ambiguous };
  const series = codexModelSeriesOf(models[0] as string);
  const model = (series && newestCodexModelId(models, series)) || (models[0] as string);
  const denial = authorModelDenial(input.authorFamily, model);
  if (denial) return { ok: false, reason: denial };
  return { ok: true, model };
}

/** file を読んで型検査する。`.tmp` は読まない。1 件でも不正なら ok: false。 */
function loadRecordFiles(
  directory: string,
  names: readonly string[],
):
  | {
      readonly ok: true;
      readonly records: DelegationRecord[];
      readonly reservations: DelegationReservation[];
      readonly reaped: Map<string, DelegationReaped>;
    }
  | { readonly ok: false } {
  const records: DelegationRecord[] = [];
  const reservations: DelegationReservation[] = [];
  const reaped = new Map<string, DelegationReaped>();
  for (const name of names) {
    if (name.endsWith(".tmp")) continue;
    const kind = RECORD_KINDS.find((ext) => name.endsWith(ext));
    if (!kind) continue;
    const stem = name.slice(0, -kind.length);
    let text: string;
    try {
      text = readFileSync(join(directory, name), "utf8");
    } catch {
      return { ok: false };
    }
    if (kind === ".json") {
      const record = parseDelegationRecord(text);
      if (!record) return { ok: false };
      records.push(record);
    } else if (kind === ".reserved") {
      const reservation = parseDelegationReservation(text);
      if (!reservation || reservation.recordId !== stem) return { ok: false };
      reservations.push(reservation);
    } else if (kind === ".abandoned") {
      if (
        !parseMarker({
          text,
          recordId: stem,
          schema: DELEGATION_ABANDONED_SCHEMA,
          keys: ABANDONED_KEYS,
        })
      )
        return { ok: false };
    } else {
      const marker = parseMarker({
        text,
        recordId: stem,
        schema: DELEGATION_REAPED_SCHEMA,
        keys: REAPED_KEYS,
      });
      if (
        !marker ||
        !isNullableHex(marker.headAtReap) ||
        marker.reapReason !== DELEGATION_REAP_REASON_UNCONFIRMED
      )
        return { ok: false };
      reaped.set(stem, marker as unknown as DelegationReaped);
    }
  }
  return { ok: true, records, reservations, reaped };
}

/**
 * 未解決の予約が exactHead の導出の範囲内か (§3.2 手順 3)。
 * 開始 HEAD が exactHead の真の子孫なら範囲外。回収済みでも範囲は閉じない (子の終了を確認していない)。
 * 祖先判定が不明なら範囲内 (fail-close)。
 */
function reservationInRange(input: {
  readonly reservation: DelegationReservation;
  readonly head: string;
  readonly isAncestor: AncestryCheck;
}): boolean {
  const { reservation, head, isAncestor } = input;
  if (reservation.headAtStart !== null && reservation.headAtStart !== head) {
    if (isAncestor(head, reservation.headAtStart) === true) return false;
  }
  return true;
}

/**
 * 終了未確認の回収 (tombstone、§3.2 手順 3a)。回収は子の終了の証拠ではないので範囲を閉じない。
 * `headAtStart` が exactHead の祖先または同一、null、判定不能のとき、author model は不明として止める。
 */
function hasUnconfirmedTombstone(input: {
  readonly reservations: readonly DelegationReservation[];
  readonly reaped: ReadonlyMap<string, DelegationReaped>;
  readonly present: ReadonlySet<string>;
  readonly family: Family;
  readonly head: string;
  readonly isAncestor: AncestryCheck;
}): boolean {
  for (const reservation of input.reservations) {
    if (!input.reaped.has(reservation.recordId)) continue;
    if (input.present.has(`${reservation.recordId}.json`)) continue;
    if (reservation.provider !== input.family || reservation.reviewLane) continue;
    const start = reservation.headAtStart;
    if (start === null || start === input.head) return true;
    if (input.isAncestor(start, input.head) !== false) return true;
  }
  return false;
}
