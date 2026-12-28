/**
 * Codex の GUI root lane へ、最新の ID と旧世代・基準外の effort を知らせる (Issue #2939)。
 * 契約: dev/docs/design/harness/L6-function-design/codex-gui-lane-model-currency.md §4
 *
 * 動いている lane のモデルは切り替えない。利用者の設定も書き換えない。知らせの失敗で
 * session や prompt を止めない。
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CODEX_MODEL_SERIES_NAMES,
  compareCodexModelVersion,
  parseCodexModelId,
} from "../../shared/codex-model-series.ts";
import { codexHomeOf } from "./gui-engine.ts";
import {
  createGuiCodexModelLookup,
  type GuiCodexModelPorts,
  nodeGuiCodexModelPorts,
} from "./gui-lookup.ts";
import { isCodexGuiRootTranscript, lastTranscriptEffort } from "./lane-transcript.ts";
import { CODEX_MODEL_REASONS, type CodexModelResolution } from "./resolution.ts";
import { codexModelRemedy } from "./spawn-check.ts";

export { isCodexGuiRootTranscript, lastTranscriptEffort };

export type CodexLaneEvent = "SessionStart" | "UserPromptSubmit";

const BASE_EFFORT = "medium";
const FETCH_RETRY_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS: Readonly<Record<CodexLaneEvent, number>> = {
  SessionStart: 30_000,
  UserPromptSubmit: 15_000,
};

export interface CodexLaneSetting {
  readonly model?: string;
  readonly effort?: string;
}

export interface CodexLaneNoticeInput {
  readonly root: CodexLaneSetting;
  /** `config.toml` の既定。SessionStart のときだけ渡す。 */
  readonly defaults?: CodexLaneSetting;
  readonly latest: readonly CodexModelResolution[];
  /** この session で前回出した内容。 */
  readonly previousKey?: string;
}

/** 出し直しの判定に使う値。model、effort、最新の ID、それを確かめられたか、直し方のどれかが変われば変わる。 */
export function codexLaneNoticeKey(input: Pick<CodexLaneNoticeInput, "root" | "latest">): string {
  const latest = input.latest.map((entry) => [
    ...(entry.ok ? [entry.series, entry.model, entry.source] : [entry.series, entry.reason]),
    ...(entry.engineMissing ? ["engine-missing"] : []),
  ]);
  return createHash("sha256")
    .update(JSON.stringify([input.root.model ?? null, input.root.effort ?? null, latest]))
    .digest("hex");
}

type KnownModel = Extract<CodexModelResolution, { ok: true }>;

function newerThan(
  model: string | undefined,
  latest: readonly CodexModelResolution[],
): KnownModel | undefined {
  const current = parseCodexModelId(model ?? "");
  const entry = latest.find((candidate) => candidate.series === current?.series);
  if (!current || !entry?.ok) return undefined;
  const known = parseCodexModelId(entry.model);
  return known && compareCodexModelVersion(current.version, known.version) < 0 ? entry : undefined;
}

function settingWarnings(
  label: string,
  setting: CodexLaneSetting,
  latest: readonly CodexModelResolution[],
): string[] {
  const warnings: string[] = [];
  const newer = newerThan(setting.model, latest);
  if (newer) {
    warnings.push(
      `${label}のモデルは古い世代の ${setting.model} です。${newer.source === "refreshed" ? "最新は" : "今わかる最も新しい ID は"} ${newer.model} です。Codex の GUI の選択欄で切り替えてください。`,
    );
  }
  if (setting.effort !== undefined && setting.effort !== BASE_EFFORT) {
    warnings.push(
      `${label}の effort は ${setting.effort} です。基準は ${BASE_EFFORT} です (浅いときの high への引き上げは可)。`,
    );
  }
  return warnings;
}

/** 知っている ID の行。今回確かめられなかった ID は、最新と書かず、一覧を最後に確かめた時刻を添える (L6 §4.3)。 */
function knownModelLines(known: readonly KnownModel[]): string[] {
  if (known.length === 0) return [];
  const ids = (source: KnownModel["source"], text: (entry: KnownModel) => string) =>
    known
      .filter((entry) => entry.source === source)
      .map(text)
      .join("、");
  const current = ids("refreshed", (entry) => `${entry.series}=${entry.model}`);
  const stale = ids(
    "unverified",
    (entry) => `${entry.series}=${entry.model} (${entry.resolvedAt})`,
  );
  return [
    ...(current ? [`Codex の最新の ID: ${current}`] : []),
    ...(stale
      ? [`今わかる ID (最新かは未確認。かっこ内は一覧を最後に確かめた時刻): ${stale}`]
      : []),
    `subagent には \`model\` にこの ID、\`reasoning_effort\` に \`${BASE_EFFORT}\`、\`fork_turns\` に \`none\` を渡す。`,
  ];
}

/** 最新を確かめられない系列を、理由と直し方ごとに 1 行にまとめる。 */
function unknownLatestWarnings(latest: readonly CodexModelResolution[]): string[] {
  const byText = new Map<string, string[]>();
  for (const entry of latest) {
    if (entry.ok && entry.source === "refreshed") continue;
    const reason = entry.ok ? CODEX_MODEL_REASONS.listUnavailable : entry.reason;
    const text = `(${reason})。この系列の subagent の起動は拒否されることがあります。${codexModelRemedy(reason, entry.engineMissing)}`;
    byText.set(text, [...(byText.get(text) ?? []), entry.series]);
  }
  return [...byText].map(
    ([text, series]) => `${series.join("、")} の最新を確かめられません ${text}`,
  );
}

/** root lane へ出す文。前回と同じ内容なら undefined (L6 §4.2)。 */
export function buildCodexLaneNotice(input: CodexLaneNoticeInput): string | undefined {
  if (codexLaneNoticeKey(input) === input.previousKey) return undefined;
  const known = input.latest.filter((entry): entry is KnownModel => entry.ok);
  const lines = ["[ut-tdd codex-lane]", ...knownModelLines(known)];
  const warnings = [
    ...settingWarnings("この lane", input.root, input.latest),
    ...settingWarnings("新しい thread の既定", input.defaults ?? {}, input.latest),
    ...unknownLatestWarnings(input.latest),
  ];
  if (warnings.length > 0) {
    lines.push(
      ...warnings.map((warning) => `- ${warning}`),
      "上の知らせを、次の返答の冒頭で PO に 1 回伝えること。",
    );
  }
  return `${lines.join("\n")}\n`;
}

/** `config.toml` の最上位 (最初の table より前) の既定だけを読む。 */
export function readCodexConfigDefaults(text: string): CodexLaneSetting {
  const top = text.split(/^\s*\[/m, 1)[0] ?? "";
  const value = (key: string) =>
    new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']*)["']`, "m").exec(top)?.[1];
  const model = value("model");
  const effort = value("model_reasoning_effort");
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

function readTextOrUndefined(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function writeState(path: string, text: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, "utf8");
  } catch {
    // 状態を残せなければ次回もう一度出るだけで、session は止めない。
  }
}

export interface CodexLaneNoticeRun {
  readonly event: CodexLaneEvent;
  readonly sessionId: string;
  readonly transcriptPath?: string;
  readonly model?: string;
  readonly stateDir: string;
  readonly configPath: string;
  readonly ports: GuiCodexModelPorts;
}

/** 4 系列の最新。取得に失敗した直後の prompt では、間隔を空けるために取得しない (L6 §4.1)。 */
function lookupLatest(run: CodexLaneNoticeRun): readonly CodexModelResolution[] {
  const failurePath = join(run.stateDir, "last-fetch-failure");
  const failedAt = Date.parse(readTextOrUndefined(failurePath)?.trim() ?? "");
  const waiting =
    run.event === "UserPromptSubmit" && run.ports.now().getTime() - failedAt < FETCH_RETRY_MS;
  const lookup = createGuiCodexModelLookup(
    waiting ? { ...run.ports, fetchList: () => undefined } : run.ports,
  );
  const latest = CODEX_MODEL_SERIES_NAMES.map((series) => lookup.latest(series));
  // 同梱の codex が無いときは取得を始めていないので、入れた直後の prompt で取得できるようにする。
  if (!waiting && lookup.fetchFailed() && !run.ports.engineMissing()) {
    writeState(failurePath, `${run.ports.now().toISOString()}\n`);
  }
  return latest;
}

function rootSetting(transcriptPath: string, model: string | undefined): CodexLaneSetting {
  const effort = lastTranscriptEffort(transcriptPath);
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

function defaultSetting(run: CodexLaneNoticeRun): Pick<CodexLaneNoticeInput, "defaults"> {
  if (run.event !== "SessionStart") return {};
  return { defaults: readCodexConfigDefaults(readTextOrUndefined(run.configPath) ?? "") };
}

/** 記録を用意し、出す文を返す。対象外の thread と、前回と同じ内容では空文字。 */
export function runCodexLaneNotice(run: CodexLaneNoticeRun): string {
  if (!run.transcriptPath || !isCodexGuiRootTranscript(run.transcriptPath)) return "";
  const latest = lookupLatest(run);
  const root = rootSetting(run.transcriptPath, run.model);
  const sessionKey = createHash("sha256").update(run.sessionId).digest("hex");
  const seenPath = join(run.stateDir, `${sessionKey}.seen`);
  const previousKey = readTextOrUndefined(seenPath)?.trim();
  const notice = buildCodexLaneNotice({
    root,
    latest,
    ...defaultSetting(run),
    ...(previousKey ? { previousKey } : {}),
  });
  if (notice === undefined) return "";
  writeState(seenPath, `${codexLaneNoticeKey({ root, latest })}\n`);
  return notice;
}

/** hook の入口が使う本番の配線。どの失敗でも空文字を返す。 */
export function codexLaneNoticeForHook(
  repoRoot: string,
  event: CodexLaneEvent,
  input: {
    readonly session_id?: string;
    readonly transcript_path?: string;
    readonly model?: unknown;
  },
): string {
  try {
    if (!isCodexGuiRootTranscript(input.transcript_path)) return "";
    return runCodexLaneNotice({
      event,
      sessionId: input.session_id ?? "ut-tdd-cli",
      ...(input.transcript_path ? { transcriptPath: input.transcript_path } : {}),
      ...(typeof input.model === "string" ? { model: input.model } : {}),
      stateDir: join(repoRoot, ".ut-tdd", "state", "codex-lane-notice"),
      configPath: join(codexHomeOf(process.env), "config.toml"),
      ports: nodeGuiCodexModelPorts(repoRoot, { timeoutMs: FETCH_TIMEOUT_MS[event] }),
    });
  } catch (error) {
    process.stderr.write(
      `codex-lane-notice: skipped (${error instanceof Error ? error.message : String(error)})\n`,
    );
    return "";
  }
}
