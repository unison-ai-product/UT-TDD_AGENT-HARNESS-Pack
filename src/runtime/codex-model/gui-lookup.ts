/**
 * GUI lane で使う「既知の最新」の決め方 (Issue #2939)。
 * 契約: dev/docs/design/harness/L6-function-design/codex-gui-lane-model-currency.md §5.3
 *
 * 知らせと subagent の検査が共有する。取得は 1 つの lookup につき 1 回だけで、結果を使い回す。
 */
import type { CodexModelSeries } from "../../shared/codex-model-series.ts";
import {
  fetchCodexModelListWith,
  guiListInvocation,
  resolveGuiCodexCommand,
} from "./gui-engine.ts";
import { codexModelRecordRoot, createCodexModelRecordStore } from "./record-store.ts";
import {
  CODEX_MODEL_REASONS,
  CODEX_MODEL_RECORD_MAX_AGE_MS,
  type CodexModelListing,
  type CodexModelPorts,
  type CodexModelRecord,
  type CodexModelResolution,
  codexModelRecordAgeMs,
  decideCodexModel,
  readCodexModelRecordSafely,
  refreshCodexModelList,
} from "./resolution.ts";

/** この時間内の GUI の記録は、取得せずに使う。 */
export const GUI_RECORD_FRESH_MS = 60 * 60_000;

export interface GuiCodexModelPorts extends CodexModelPorts {
  /** CLI の経路の記録。GUI の記録が使えないときだけ、`unverified` として読む。 */
  readonly readCliRecord: (series: CodexModelSeries) => CodexModelRecord | undefined;
  /** 拡張機能に同梱の `codex` が見つからないか。取得できなかったときの直し方を選ぶのに使う。 */
  readonly engineMissing: () => boolean;
}

export interface GuiCodexModelLookup {
  readonly latest: (series: CodexModelSeries) => CodexModelResolution;
  /** 記録が新しくても一覧を取得し直す。この lookup で取得済みなら、その結果を使う。 */
  readonly refetched: (series: CodexModelSeries) => CodexModelResolution;
  /** 取得を試みて `refreshed` にならなかったか。 */
  readonly fetchFailed: () => boolean;
}

export function createGuiCodexModelLookup(ports: GuiCodexModelPorts): GuiCodexModelLookup {
  let listing: CodexModelListing | undefined;
  const usable = (record: CodexModelRecord | undefined): boolean =>
    record !== undefined &&
    codexModelRecordAgeMs(record, ports.now()) <= CODEX_MODEL_RECORD_MAX_AGE_MS;

  const refetched = (series: CodexModelSeries): CodexModelResolution => {
    listing ??= refreshCodexModelList(ports);
    const gui = readCodexModelRecordSafely(ports, series);
    let record = gui;
    if (!usable(gui)) {
      const cli = readCodexModelRecordSafely({ readRecord: ports.readCliRecord }, series);
      record = usable(cli) ? cli : (gui ?? cli);
    }
    const decided = decideCodexModel({ series, listing, record, now: ports.now() });
    return listing.state !== "refreshed" && ports.engineMissing()
      ? { ...decided, engineMissing: true }
      : decided;
  };

  const latest = (series: CodexModelSeries): CodexModelResolution => {
    if (listing) return refetched(series);
    const now = ports.now();
    const record = readCodexModelRecordSafely(ports, series);
    if (!record || codexModelRecordAgeMs(record, now) > GUI_RECORD_FRESH_MS) {
      return refetched(series);
    }
    const known = decideCodexModel({
      series,
      listing: { state: "unverified", entries: [] },
      record,
      now,
    });
    // 提供終了日を過ぎた記録は、取得し直せれば新しい世代が分かる。
    if (!known.ok && known.reason === CODEX_MODEL_REASONS.latestUnavailable) {
      return refetched(series);
    }
    // 1 時間以内に確かめた記録なので、確かめ済みとして扱う。
    return known.ok ? { ...known, source: "refreshed" } : known;
  };

  return {
    latest,
    refetched,
    fetchFailed: () => listing !== undefined && listing.state !== "refreshed",
  };
}

export function nodeGuiCodexModelPorts(
  repoRoot: string,
  options: { readonly timeoutMs: number; readonly env?: NodeJS.ProcessEnv },
): GuiCodexModelPorts {
  const root = codexModelRecordRoot(repoRoot);
  const gui = createCodexModelRecordStore(root, "gui");
  const env = options.env ?? process.env;
  return {
    fetchList: () =>
      fetchCodexModelListWith(() => guiListInvocation(env), { env, timeoutMs: options.timeoutMs }),
    readRecord: gui.read,
    writeRecord: gui.write,
    readCliRecord: createCodexModelRecordStore(root, "cli").read,
    engineMissing: () => resolveGuiCodexCommand(env) === undefined,
    now: () => new Date(),
  };
}
