/**
 * Codex の系列を最新世代の ID へ解決する (Issue #2939)。
 * 契約: dev/docs/design/harness/L6-function-design/codex-model-series-resolution.md §4
 *
 * 最新と確かめられないときに、下の版や別の系列へ替える経路は置かない。I/O は port で受ける。
 */
import {
  CODEX_MODEL_SERIES_NAMES,
  type CodexModelListEntry,
  type CodexModelSeries,
  isCodexModelRetired,
  newestCodexModelId,
  selectLatestCodexModel,
} from "../../shared/codex-model-series.ts";

export const CODEX_MODEL_REASONS = {
  listUnavailable: "codex_model_list_unavailable",
  recordExpired: "codex_model_record_expired",
  seriesNotListed: "codex_model_series_not_listed",
  latestUnavailable: "codex_model_latest_unavailable",
} as const;
export type CodexModelReason = (typeof CODEX_MODEL_REASONS)[keyof typeof CODEX_MODEL_REASONS];

const MINUTE_MS = 60_000;
/** cache の `fetched_at` を、今回の取得の証拠とみなす幅 (L6 §4.2)。 */
const LIST_FRESHNESS_MS = 10 * MINUTE_MS;
/** 最後の解決結果で続けられる期間 (L6 §4.3)。 */
export const CODEX_MODEL_RECORD_MAX_AGE_MS = 7 * 24 * 60 * MINUTE_MS;

/** 最後の `refreshed` の結果。`model: null` は、最新の一覧にその系列が無かったことを表す。 */
export interface CodexModelRecord {
  readonly model: string | null;
  readonly retirementAt: string | null;
  readonly fetchedAt: string;
  readonly resolvedAt: string;
}

export interface CodexModelListOutput {
  readonly stdout: string;
  /** 取得後の `models_cache.json`。鮮度の証拠にだけ使う。 */
  readonly cacheText: string | undefined;
  readonly endedAt: Date;
}

export interface CodexModelPorts {
  /** 一覧を 1 回取得する。非 0 終了・時間切れは undefined。 */
  readonly fetchList: () => CodexModelListOutput | undefined;
  readonly readRecord: (series: CodexModelSeries) => CodexModelRecord | undefined;
  readonly writeRecord: (series: CodexModelSeries, record: CodexModelRecord) => void;
  readonly now: () => Date;
}

export type CodexModelListing =
  | {
      readonly state: "refreshed";
      readonly entries: readonly CodexModelListEntry[];
      readonly fetchedAt: string;
    }
  | { readonly state: "unverified"; readonly entries: readonly CodexModelListEntry[] };

/** GUI の経路で一覧を取得しようとして、同梱の `codex` が見つからなかった。直し方だけを変える。 */
interface EngineMissing {
  readonly engineMissing?: true;
}

export type CodexModelResolution = EngineMissing &
  (
    | {
        readonly ok: true;
        readonly series: CodexModelSeries;
        readonly model: string;
        readonly source: "refreshed" | "unverified";
        /** 最後に `refreshed` で解決した時刻。 */
        readonly resolvedAt: string;
      }
    | {
        readonly ok: false;
        readonly series: CodexModelSeries;
        readonly reason: CodexModelReason;
      }
  );

function parseEntries(text: string): CodexModelListEntry[] | undefined {
  const models = (JSON.parse(text) as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) return undefined;
  const entries: CodexModelListEntry[] = [];
  for (const model of models as Array<Record<string, unknown> | null>) {
    if (typeof model?.slug !== "string") return undefined;
    const upgrade = model.upgrade as { retirement_at?: unknown } | null | undefined;
    const retirement = upgrade?.retirement_at;
    entries.push({
      id: model.slug,
      ...(typeof model.visibility === "string" ? { visibility: model.visibility } : {}),
      ...(retirement === undefined || retirement === null
        ? {}
        : { retirementAt: String(retirement) }),
    });
  }
  return entries;
}

function parseOrUndefined<T>(parse: () => T): T | undefined {
  try {
    return parse();
  } catch {
    return undefined;
  }
}

const visibilitySet = (entries: readonly CodexModelListEntry[]): string =>
  JSON.stringify([...new Set(entries.map((e) => `${e.id}\0${e.visibility ?? ""}`))].sort());

/** 取得した一覧が今回更新されたものかを、cache の時刻と集合の一致で判定する (L6 §4.2)。 */
export function classifyCodexModelList(
  output: CodexModelListOutput | undefined,
): CodexModelListing {
  const entries = output && parseOrUndefined(() => parseEntries(output.stdout));
  if (!output || !entries) return { state: "unverified", entries: [] };
  const cacheText = output.cacheText;
  const cache =
    cacheText === undefined
      ? undefined
      : parseOrUndefined(() => ({
          entries: parseEntries(cacheText),
          fetchedAt: (JSON.parse(cacheText) as { fetched_at?: unknown }).fetched_at,
        }));
  if (!cache?.entries || typeof cache.fetchedAt !== "string") {
    return { state: "unverified", entries };
  }
  const age = output.endedAt.getTime() - Date.parse(cache.fetchedAt);
  const fresh = age >= 0 && age <= LIST_FRESHNESS_MS;
  return fresh && visibilitySet(cache.entries) === visibilitySet(entries)
    ? { state: "refreshed", entries, fetchedAt: cache.fetchedAt }
    : { state: "unverified", entries };
}

/** 記録の経過時間。未来の時刻の記録は期限が来ないので、使える記録として扱わない。 */
export function codexModelRecordAgeMs(record: CodexModelRecord, now: Date): number {
  const age = now.getTime() - Date.parse(record.resolvedAt);
  return age >= -MINUTE_MS ? Math.max(0, age) : Number.POSITIVE_INFINITY;
}

/** 選び方の表 (L6 §4.3)。止める条件を、続ける条件より先に当てはめる。 */
export function decideCodexModel(input: {
  readonly series: CodexModelSeries;
  readonly listing: CodexModelListing;
  readonly record: CodexModelRecord | undefined;
  readonly now: Date;
}): CodexModelResolution {
  const { series, listing, record, now } = input;
  const stop = (reason: CodexModelReason): CodexModelResolution => ({ ok: false, series, reason });
  const listed = selectLatestCodexModel(listing.entries, series, now);
  if (listing.state === "refreshed") {
    return listed
      ? { ok: true, series, model: listed, source: "refreshed", resolvedAt: now.toISOString() }
      : stop(CODEX_MODEL_REASONS.seriesNotListed);
  }
  if (!record) return stop(CODEX_MODEL_REASONS.listUnavailable);
  if (codexModelRecordAgeMs(record, now) > CODEX_MODEL_RECORD_MAX_AGE_MS) {
    return stop(CODEX_MODEL_REASONS.recordExpired);
  }
  if (record.model === null) return stop(CODEX_MODEL_REASONS.seriesNotListed);
  const model = newestCodexModelId([record.model, ...(listed ? [listed] : [])], series);
  if (!model) return stop(CODEX_MODEL_REASONS.listUnavailable);
  const retirements = [
    model === record.model ? record.retirementAt : undefined,
    ...listing.entries.filter((entry) => entry.id === model).map((entry) => entry.retirementAt),
  ];
  if (retirements.some((at) => isCodexModelRetired(at, now))) {
    return stop(CODEX_MODEL_REASONS.latestUnavailable);
  }
  return { ok: true, series, model, source: "unverified", resolvedAt: record.resolvedAt };
}

/** 一覧を 1 回取得し、`refreshed` なら全系列分を保存する。保存の失敗では止めない。 */
export function refreshCodexModelList(ports: CodexModelPorts): CodexModelListing {
  const listing = classifyCodexModelList(ports.fetchList());
  if (listing.state !== "refreshed") return listing;
  const now = ports.now();
  for (const series of CODEX_MODEL_SERIES_NAMES) {
    const model = selectLatestCodexModel(listing.entries, series, now) ?? null;
    const entry = listing.entries.find((candidate) => candidate.id === model);
    try {
      ports.writeRecord(series, {
        model,
        retirementAt: entry?.retirementAt ?? null,
        fetchedAt: listing.fetchedAt,
        resolvedAt: now.toISOString(),
      });
    } catch {
      // 記録は次回の補助であり、今回の解決結果には影響しない (L6 §4.4)。
    }
  }
  return listing;
}

/** 読み取りの例外は「記録なし」。比べるものが無ければ decideCodexModel が止める。 */
export function readCodexModelRecordSafely(
  ports: Pick<CodexModelPorts, "readRecord">,
  series: CodexModelSeries,
): CodexModelRecord | undefined {
  return parseOrUndefined(() => ports.readRecord(series));
}

/** CLI の経路の解決。起動 1 回につき 1 回だけ呼ぶ。 */
export function resolveCodexModel(
  series: CodexModelSeries,
  ports: CodexModelPorts,
): CodexModelResolution {
  const listing = refreshCodexModelList(ports);
  return decideCodexModel({
    series,
    listing,
    record: readCodexModelRecordSafely(ports, series),
    now: ports.now(),
  });
}
