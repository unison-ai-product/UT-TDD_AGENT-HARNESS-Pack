import { join } from "node:path";
import type { ReviewFamily } from "../shared/review-family.ts";

// Antigravity (AG) の GUI の会話の記録を読む境界 (Issue #2274)。AG の記録の形に依存する知識はここだけに置く。
// Issue #2274
//
// 実測: `~/.gemini/antigravity/brain/<会話 ID>/.system_generated/logs/transcript.jsonl` の
// `PLANNER_RESPONSE` の行が `model` を持つ (2026-12-25、250 会話、20,232 行で欠落 0)。

/** AG の GUI は、会話の中で動かす shell にこの環境変数で会話 ID を渡す (2026-12-25 に実測、#3110)。 */
export const ANTIGRAVITY_SESSION_ENV = "ANTIGRAVITY_CONVERSATION_ID";

export function antigravityTranscriptPath(homeDir: string, conversationId: string): string {
  return join(
    homeDir,
    ".gemini",
    "antigravity",
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

/** model の提供元。AG は Google 以外の model も動かすので、runtime の名前からは決めない。 */
function familyOfModel(model: string): ReviewFamily | undefined {
  if (/^gemini-/.test(model)) return "gemini";
  if (/^claude-/.test(model)) return "claude";
  if (/^gpt-/.test(model)) return "codex";
  return undefined;
}

interface TranscriptLine {
  readonly type?: unknown;
  readonly model?: unknown;
}

function parseLine(line: string): TranscriptLine | null {
  try {
    return JSON.parse(line) as TranscriptLine | null;
  } catch {
    // 書き込み途中の末尾行は根拠にしない。
    return null;
  }
}

/** 会話の最後の応答の model とその提供元。model が無いか提供元が分からなければ undefined。 */
export function antigravityReviewerModel(
  transcript: string,
): { readonly provider: ReviewFamily; readonly model: string } | undefined {
  const model = transcript
    .split("\n")
    .map(parseLine)
    .findLast((entry) => entry?.type === "PLANNER_RESPONSE")?.model;
  if (typeof model !== "string") return undefined;
  const provider = familyOfModel(model);
  // AG は推論の強さを ID の末尾に付ける (`-high` など)。model の同定には使わない。
  return provider && { provider, model: model.replace(/-(?:none|low|medium|high|xhigh|max)$/, "") };
}
