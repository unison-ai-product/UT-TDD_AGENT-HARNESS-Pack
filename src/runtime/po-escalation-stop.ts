/**
 * po-escalation-stop — Stop 境界の薄い配線 (#1554、L6 §4.5)。fail-open。
 * 純関数は po-escalation.ts。ここだけが transcript・記録 file を読み書きする。
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ensureDir } from "../shared/fs.ts";
import {
  classifyPoEscalation,
  decidePoEscalation,
  type EscalationClassification,
  type EscalationInput,
  hasAdvisorAttempt,
  PO_ESCALATION_MODE,
  type PoEscalationMode,
  type StopContext,
  type TranscriptEntry,
} from "./po-escalation.ts";

export interface PoEscalationStopInput {
  session_id?: string;
  transcript_path?: string;
  last_assistant_message?: string;
  stop_hook_active?: boolean;
}
export interface PoEscalationStopOptions {
  input: PoEscalationStopInput;
  repoRoot: string;
  env: Record<string, string | undefined>;
  mode: PoEscalationMode;
  now?: () => string;
  /** テスト用の差し替え (分類で例外が出ても fail-open であることの検証)。 */
  classify?: (input: EscalationInput) => EscalationClassification;
}
export interface PoEscalationStopResult {
  exitCode: 0 | 2;
  stderr: string;
}

export const PO_ESCALATION_LOG_REL = join(".ut-tdd", "logs", "session", "po-escalation.jsonl");
const DAY_MS = 24 * 60 * 60 * 1000;
const BLOCK_MESSAGE =
  'PO への判断依頼を検出しました。まず `ut-tdd advisor --decision <design|progress|uiux|implementation|troubleshooting> --current-model <model> --execute --task "<判断内容>"` で相談し、その判断で作業を続けてください。高影響境界 (認証・認可・決済・PII・secret・ライセンス・破壊的なデータ操作・本番基盤・外部 API の前提) の承認を求める場合は、その境界名を依頼文に明記してください。\n';

export function detectRuntime(env: Record<string, string | undefined>): "claude" | "other" {
  if (!env.CLAUDE_PROJECT_DIR) return "other";
  return Object.keys(env).some((k) => k.startsWith("CODEX_") && env[k] !== undefined)
    ? "other"
    : "claude";
}

interface TurnView {
  resolved: boolean;
  entries: TranscriptEntry[];
  askText: string | null;
  lastAssistantText: string;
}

function contentBlocks(line: Record<string, unknown>): unknown[] {
  const content = (line.message as { content?: unknown } | undefined)?.content;
  return Array.isArray(content) ? content : [];
}

function isHumanUtterance(line: Record<string, unknown>): boolean {
  if (line.type !== "user" || line.isSidechain === true) return false;
  const content = (line.message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return true;
  const blocks = contentBlocks(line) as { type?: string }[];
  return blocks.length > 0 && !blocks.some((b) => b?.type === "tool_result");
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) collectStrings(v, out);
  else if (value && typeof value === "object")
    for (const v of Object.values(value)) collectStrings(v, out);
}

export function parseTurn(text: string | null): TurnView {
  const view: TurnView = { resolved: false, entries: [], askText: null, lastAssistantText: "" };
  if (text === null) return view;
  const asks: string[] = [];
  let corrupt = false;
  let lastMessageId: string | null = null;
  for (const raw of text.split("\n")) {
    if (raw.trim() === "") continue;
    let line: Record<string, unknown>;
    try {
      line = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      corrupt = true;
      continue;
    }
    if (!line || typeof line !== "object") continue;
    if (isHumanUtterance(line)) {
      view.resolved = true;
      view.entries = [];
      asks.length = 0;
      view.lastAssistantText = "";
    } else if (line.type === "assistant" && line.isSidechain !== true) {
      const messageId = (line.message as { id?: unknown } | undefined)?.id;
      const id = typeof messageId === "string" ? messageId : null;
      const blocks = contentBlocks(line) as Record<string, unknown>[];
      const texts = blocks.flatMap((b) =>
        b?.type === "text" && typeof b.text === "string" ? [b.text] : [],
      );
      if (texts.length > 0) {
        const joined = texts.join("");
        view.lastAssistantText =
          id !== null && id === lastMessageId ? view.lastAssistantText + joined : joined;
      }
      if (id !== null) lastMessageId = id;
      for (const b of blocks) {
        if (b?.type !== "tool_use") continue;
        const name = typeof b.name === "string" ? b.name : undefined;
        view.entries.push({ role: "assistant", toolName: name, toolInput: b.input });
        if (name === "AskUserQuestion") collectStrings(b.input, asks);
      }
    }
  }
  view.askText = asks.length > 0 ? asks.join("\n") : null;
  if (corrupt) view.resolved = false;
  return view;
}

function readText(path: string | undefined): string | null {
  if (!path || !existsSync(path)) return null;
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function countRepeats(
  logPath: string,
  key: { sessionId: string; hash: string | null },
  nowMs: number,
): number {
  const { sessionId, hash } = key;
  if (hash === null) return 0;
  const text = readText(logPath);
  if (text === null) return 0;
  let n = 0;
  for (const raw of text.split("\n")) {
    try {
      const row = JSON.parse(raw) as { ts?: string; session_id?: string; requestHash?: string };
      const age = nowMs - Date.parse(row.ts ?? "");
      if (row.session_id === sessionId && row.requestHash === hash && age >= 0 && age <= DAY_MS)
        n += 1;
    } catch {
      // 壊れた行は数えない
    }
  }
  return n;
}

function evaluate(opts: PoEscalationStopOptions) {
  const turn = parseTurn(readText(opts.input.transcript_path));
  const finalMessage = opts.input.last_assistant_message ?? turn.lastAssistantText;
  const c = (opts.classify ?? classifyPoEscalation)({
    finalMessage,
    askUserQuestionText: turn.askText,
  });
  const ctx: StopContext = {
    stopHookActive: opts.input.stop_hook_active === true,
    turnResolved: turn.resolved,
    advisorConsulted: hasAdvisorAttempt(turn.entries),
    runtime: detectRuntime(opts.env),
  };
  return {
    c,
    ctx,
    decision: decidePoEscalation(c, ctx, opts.mode),
  };
}

export function runPoEscalationStopCheck(opts: PoEscalationStopOptions): PoEscalationStopResult {
  try {
    const { c, ctx, decision } = evaluate(opts);
    if (ctx.runtime !== "claude" || decision.reason === "no_request") {
      return { exitCode: 0, stderr: "" };
    }
    const ts = (opts.now ?? (() => new Date().toISOString()))();
    const sessionId = opts.input.session_id ?? "ut-tdd-cli";
    const logPath = join(opts.repoRoot, PO_ESCALATION_LOG_REL);
    const repeatCount = countRepeats(logPath, { sessionId, hash: c.requestHash }, Date.parse(ts));
    ensureDir(join(opts.repoRoot, ".ut-tdd", "logs", "session"), { recursive: true });
    const row = {
      ts,
      session_id: sessionId,
      mode: opts.mode,
      verdict: decision.verdict,
      reason: decision.reason,
      patternIds: c.patternIds,
      requestKinds: c.requestKinds,
      highImpact: c.highImpact,
      requestHash: c.requestHash,
      repeatCount,
    };
    appendFileSync(logPath, `${JSON.stringify(row)}\n`);
    return decision.verdict === "block"
      ? { exitCode: 2, stderr: BLOCK_MESSAGE }
      : { exitCode: 0, stderr: "" };
  } catch {
    return { exitCode: 0, stderr: "" };
  }
}

/** `session summary` の action から呼ぶ入口。stderr 出力と exit code の反映までを持つ (fail-open)。 */
export function applyPoEscalationStopCheck(input: object, repoRoot: string): void {
  const r = runPoEscalationStopCheck({
    input: input as PoEscalationStopInput,
    repoRoot,
    env: process.env,
    mode: PO_ESCALATION_MODE,
  });
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.exitCode !== 0) process.exitCode = r.exitCode;
}
