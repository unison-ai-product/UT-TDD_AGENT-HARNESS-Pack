import { codexModelSeriesOf } from "../shared/codex-model-series.ts";

const CLAUDE_VERSIONED_ID = /^claude-(fable|opus|sonnet|haiku)-\d{1,2}(?:-\d{1,2})?(?:-\d{8})?$/;

/**
 * 版付きの Claude ID (`claude-<family>-<N>[-<M>][-<日付>]`) を family の alias へ写す。記録済みの
 * author model・receipt・session を、世代に依らず同じ tier で解決するための表引き専用の正規化である。
 * 形が一致しないもの (Codex の ID、未知の model) は入力のまま返し、表に無ければ未知として扱う。
 */
export function canonicalModelId(model: string): string {
  return CLAUDE_VERSIONED_ID.exec(model)?.[1] ?? model;
}

/** 表引き (rank・下限・ラダー) の key。Codex の世代付き ID は系列名になる (#2939)。 */
export function modelTierKey(model: string): string {
  return codexModelSeriesOf(model) ?? canonicalModelId(model);
}
