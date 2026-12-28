/**
 * Codex の GUI lane が起動する subagent のモデルの検査 (Issue #2939)。
 * 契約: dev/docs/design/harness/L6-function-design/codex-gui-lane-model-currency.md §5
 *
 * 最新が分からないことを理由に許可する経路は置かない。
 */
import {
  type CodexModelId,
  type CodexModelSeries,
  compareCodexModelVersion,
  parseCodexModelId,
} from "../../shared/codex-model-series.ts";
import type { GuardDecision } from "../agent-guard.ts";
import { GUI_EXTENSION_ROOTS } from "./gui-engine.ts";
import {
  createGuiCodexModelLookup,
  type GuiCodexModelPorts,
  nodeGuiCodexModelPorts,
} from "./gui-lookup.ts";
import type { CodexModelReason, CodexModelResolution } from "./resolution.ts";

const PREFIX = "[ut-tdd-guard]";
/** subagent の既定の系列。`model` が無いときの直し方に使う。 */
const SUBAGENT_SERIES: CodexModelSeries = "luna";
const SPAWN_FETCH_TIMEOUT_MS = 15_000;
/** hook の制限 (60 秒) より前に必ず結果を返すための上限。 */
export const CODEX_SPAWN_CHECK_LIMIT_MS = 45_000;

const RETRY_REMEDY =
  "通信と Codex のログインを確かめて、起動し直してください。検査が一覧の取得をもう一度試みます。";
const ENGINE_MISSING_REMEDY = `VS Code の Codex の拡張機能 (openai.chatgpt-*) に同梱の codex が見つかりません。探した場所: ${GUI_EXTENSION_ROOTS.map((root) => `~/${root}`).join("、")}。この lane が動いている側 (Remote では接続先) の VS Code に Codex の拡張機能を入れて、起動し直してください。`;
const REASON_REMEDY: Readonly<Record<CodexModelReason, string>> = {
  codex_model_list_unavailable: RETRY_REMEDY,
  codex_model_record_expired: RETRY_REMEDY,
  codex_model_series_not_listed:
    "提供側の一覧にこの系列がありません。起動し直しても直りません。役割の割当の変更が要るので、control lane に知らせてください。",
  codex_model_latest_unavailable:
    "既知の最新の提供が終わっています。一覧を取得し直せれば直ります。続くときは control lane に知らせてください。",
};

/** 直し方。同梱の `codex` が見つからないときは、理由によらず、それを先に直す (L6 §5.2)。 */
export const codexModelRemedy = (reason: CodexModelReason, engineMissing = false): string =>
  engineMissing ? ENGINE_MISSING_REMEDY : REASON_REMEDY[reason];

const block = (message: string): GuardDecision => ({
  code: 2,
  message: `${PREFIX} BLOCK: ${message}`,
});

const useInstead = (latest: CodexModelResolution): string =>
  latest.ok
    ? `model: "${latest.model}"、fork_turns: "none" を指定して起動し直してください。`
    : unknownLatest(latest);

const unknownLatest = (latest: Extract<CodexModelResolution, { ok: false }>): string =>
  `${latest.series} の最新を確かめられません (${latest.reason})。${codexModelRemedy(latest.reason, latest.engineMissing)}`;

function ageText(resolvedAt: string, now: Date): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - Date.parse(resolvedAt)) / 60_000));
  return minutes < 60 ? `${minutes} 分前` : `${Math.floor(minutes / 60)} 時間前`;
}

/** 判定の表 (L6 §5.2)。`latest` は要求された系列の既知の最新、または得られない理由。 */
export function evaluateCodexSpawn(
  input: { readonly requested: string; readonly parsed: CodexModelId | undefined },
  latest: CodexModelResolution,
  now: Date,
): GuardDecision {
  const { requested, parsed } = input;
  if (!requested) {
    return block(
      `subagent の model が指定されていません (root のモデルを引き継ぎます)。${useInstead(latest)}`,
    );
  }
  if (!parsed) {
    return block(`model=${requested} は Codex の世代付き ID ではありません。${useInstead(latest)}`);
  }
  if (!latest.ok) return block(unknownLatest(latest));
  const known = parseCodexModelId(latest.model);
  if (known?.series !== parsed.series) {
    return block(`model=${requested} の系列の最新を判定できません。`);
  }
  const order = compareCodexModelVersion(parsed.version, known.version);
  if (order < 0) {
    return block(`model=${requested} は古い世代です。${useInstead(latest)}`);
  }
  if (latest.source === "refreshed") {
    return requested === latest.model
      ? { code: 0 }
      : block(`model=${requested} は提供中の一覧にありません。${useInstead(latest)}`);
  }
  // 時刻は一覧を確かめた時刻で、ID を確かめた時刻とは限らない (知らせと同じ意味にする)。
  const checked = `一覧を最後に確かめたのは ${ageText(latest.resolvedAt, now)}、今わかる最も新しい ID は ${latest.model} (最新かは未確認) です`;
  return {
    code: 0,
    message: `${PREFIX} WARN: Codex の一覧を更新できません。${checked}。model=${requested} で続けます。`,
  };
}

/** 記録と一覧から既知の最新を求めて判定する。例外と時間切れは拒否する。 */
export function checkCodexSpawn(
  toolInput: { readonly model?: unknown } | null | undefined,
  createPorts: () => GuiCodexModelPorts,
): GuardDecision {
  try {
    const ports = createPorts();
    const startedAt = ports.now().getTime();
    const requested = typeof toolInput?.model === "string" ? toolInput.model.trim() : "";
    const parsed = parseCodexModelId(requested);
    const series = parsed?.series ?? SUBAGENT_SERIES;
    const lookup = createGuiCodexModelLookup(ports);
    let latest = lookup.latest(series);
    const known = latest.ok ? parseCodexModelId(latest.model) : undefined;
    if (parsed && known && compareCodexModelVersion(parsed.version, known.version) > 0) {
      latest = lookup.refetched(series);
    }
    const now = ports.now();
    if (now.getTime() - startedAt > CODEX_SPAWN_CHECK_LIMIT_MS) {
      return block(`subagent のモデルの検査が時間内に終わりませんでした。${RETRY_REMEDY}`);
    }
    return evaluateCodexSpawn({ requested, parsed }, latest, now);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return block(`subagent のモデルを検査できませんでした (${detail})。${RETRY_REMEDY}`);
  }
}

/** hook の入口が使う本番の配線。 */
export function nodeCodexSpawnCheck(
  repoRoot: string,
): (toolInput: { readonly model?: unknown } | null | undefined) => GuardDecision {
  return (toolInput) =>
    checkCodexSpawn(toolInput, () =>
      nodeGuiCodexModelPorts(repoRoot, { timeoutMs: SPAWN_FETCH_TIMEOUT_MS }),
    );
}
