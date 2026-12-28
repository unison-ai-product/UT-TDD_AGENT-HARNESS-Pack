import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReviewFamily } from "../shared/review-family.ts";
import {
  ANTIGRAVITY_SESSION_ENV,
  antigravityReviewerModel,
  antigravityTranscriptPath,
} from "./antigravity-session.ts";

// 判定を提出する GUI セッションの特定 (#907)。環境変数の session id だけでは受理せず、その provider 自身の
// session 記録を引いて family と model を導く。手入力の宣言は受け取らない。
// Issue #907

export type ReviewerSessionResult =
  | {
      readonly ok: true;
      /** 実際に動いた model の提供元。 */
      readonly provider: ReviewFamily;
      readonly sessionId: string;
      readonly model: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "reviewer_session_ambiguous"
        | "reviewer_session_unresolved"
        | "reviewer_session_record_missing"
        | "reviewer_session_model_missing";
    };

type SessionRuntime = "codex" | "claude" | "antigravity";

/** Claude は `projects/<slug>/<id>.jsonl`、Codex は `sessions/<日付>/rollout-<時刻>-<id>.jsonl`。 */
function findSessionRecords(
  provider: SessionRuntime,
  homeDir: string,
  sessionId: string,
): string[] {
  if (provider === "claude") {
    const projects = join(homeDir, ".claude", "projects");
    return readdirSync(projects)
      .map((slug) => join(projects, slug, `${sessionId}.jsonl`))
      .filter((path) => existsSync(path));
  }
  if (provider === "antigravity") {
    const path = antigravityTranscriptPath(homeDir, sessionId);
    return existsSync(path) ? [path] : [];
  }
  const sessions = join(homeDir, ".codex", "sessions");
  return readdirSync(sessions, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(`-${sessionId}.jsonl`))
    .map((name) => join(sessions, name));
}

function readSessionRecord(
  provider: SessionRuntime,
  homeDir: string,
  sessionId: string,
): string | null {
  try {
    const records = findSessionRecords(provider, homeDir, sessionId);
    return records.length === 1 ? readFileSync(records[0] as string, "utf8") : null;
  } catch {
    // 保存先が無い・読めないものは「記録なし」として拒否する。
    return null;
  }
}

interface SessionLine {
  readonly type?: unknown;
  readonly isSidechain?: unknown;
  readonly message?: { readonly model?: unknown };
  readonly payload?: { readonly model?: unknown };
}

function parseLine(line: string): SessionLine | null {
  try {
    return JSON.parse(line) as SessionLine | null;
  } catch {
    // 書き込み途中の末尾行は model の根拠にしない。
    return null;
  }
}

/** 記録の最後の model。Claude の subagent の行と、応答ではない `<synthetic>` は採らない。 */
function latestModel(provider: "codex" | "claude", text: string): string | undefined {
  for (const line of text.split("\n").reverse()) {
    const entry = parseLine(line);
    const model =
      provider === "claude"
        ? entry?.type === "assistant" && entry.isSidechain !== true && entry.message?.model
        : entry?.type === "turn_context" && entry.payload?.model;
    if (typeof model === "string" && model && model !== "<synthetic>") return model;
  }
  return undefined;
}

export function resolveReviewerSession(input: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
}): ReviewerSessionResult {
  const inClaude = input.env.CLAUDECODE === "1";
  const codexId = input.env.CODEX_THREAD_ID?.trim();
  const antigravityId = input.env[ANTIGRAVITY_SESSION_ENV]?.trim();
  if ([inClaude, codexId, antigravityId].filter(Boolean).length > 1)
    return { ok: false, reason: "reviewer_session_ambiguous" };
  const provider = inClaude ? "claude" : antigravityId ? "antigravity" : "codex";
  const sessionId = inClaude ? input.env.CLAUDE_CODE_SESSION_ID?.trim() : antigravityId || codexId;
  if (!sessionId) return { ok: false, reason: "reviewer_session_unresolved" };
  const record = /^[0-9A-Za-z-]+$/.test(sessionId)
    ? readSessionRecord(provider, input.homeDir, sessionId)
    : null;
  if (record === null) return { ok: false, reason: "reviewer_session_record_missing" };
  if (provider === "antigravity") {
    const observed = antigravityReviewerModel(record);
    return observed
      ? { ok: true, sessionId, ...observed }
      : { ok: false, reason: "reviewer_session_model_missing" };
  }
  const model = latestModel(provider, record);
  if (!model) return { ok: false, reason: "reviewer_session_model_missing" };
  return { ok: true, provider, sessionId, model };
}
