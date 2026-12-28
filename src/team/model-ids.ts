import { CODEX_MODEL_SERIES_NAMES } from "../shared/codex-model-series.ts";

const CODEX_WORKER_MODEL_ID = "luna";

/**
 * 正本モデル ID カタログ (SSoT)。tier-router の `TIER_TABLE` と本ファイルの `modelForProvider`
 * は同じ ID を二重に literal で持っていた (PLAN-L7-58 carry: typo/drift の温床)。両者がこの 1 箇所を
 * 参照することで ID 定義を一元化する。team→task は無く tier-router(task)→model-policy(team) の
 * 既存一方向 edge なので、ここに置いても循環しない。
 *
 * 価格表 (`src/state-db/token-tracker.ts`) は外部 pricing 由来の別正本 (pro/mini/nano を含む superset)
 * なので統合しない — router の roster とは関心が異なる。
 */
export const MODEL_IDS = {
  claude: {
    /** フロンティア (advisor 一次相談先)。Claude は世代を固定せず alias を指定する (#733)。 */
    fable: "fable",
    opus: "opus",
    sonnet: "sonnet",
    haiku: "haiku",
  },
  codex: {
    /** T0 フロンティア (検証/設計/相談の最上位帯)。 */
    frontier: "sol",
    /** T1 フロンティア以外の Codex worker role 共通実 ID (PO 指定 #911)。 */
    worker: CODEX_WORKER_MODEL_ID,
    luna: CODEX_WORKER_MODEL_ID,
    spark: CODEX_WORKER_MODEL_ID,
    mini: CODEX_WORKER_MODEL_ID,
    codex: CODEX_WORKER_MODEL_ID,
    /** frontier でも浅いときの相談先 (L6 codex-model-series-resolution §3.2)。 */
    escalation: "astra",
  },
} as const;

/** family が受ける model の key。Codex は系列の表の全系列 (役割の無い系列を含む)。 */
export function providerModelIds(provider: "claude" | "codex"): readonly string[] {
  return provider === "codex" ? CODEX_MODEL_SERIES_NAMES : Object.values(MODEL_IDS.claude);
}
