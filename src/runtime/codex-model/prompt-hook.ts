/**
 * Codex の UserPromptSubmit の入口 (Issue #2939)。
 * 契約: dev/docs/design/harness/L6-function-design/codex-gui-lane-model-currency.md §4.1
 *
 * 入力のたびに動くので、CLI 全体は読み込まない。対象の thread と分かってから、知らせの処理を
 * 読み込む。どの失敗でも終了コード 0 で終わり、入力を止めない。
 */
import { readFileSync } from "node:fs";
import { isCodexGuiRootTranscript } from "./lane-transcript.ts";

interface PromptHookInput {
  readonly session_id?: string;
  readonly transcript_path?: string;
  readonly model?: unknown;
}

try {
  const raw = process.stdin.isTTY ? "" : readFileSync(0, "utf8");
  const text = raw.replace(/^\uFEFF/, "").trim();
  const input = (text ? JSON.parse(text) : null) as PromptHookInput | null;
  if (isCodexGuiRootTranscript(input?.transcript_path)) {
    const [{ codexLaneNoticeForHook }, { requireRuntimeRepoRoot }] = await Promise.all([
      import("./lane-notice.ts"),
      import("../repo-root.ts"),
    ]);
    const repoRoot = requireRuntimeRepoRoot({ allowCwdFallback: true });
    process.stdout.write(codexLaneNoticeForHook(repoRoot, "UserPromptSubmit", input ?? {}));
  }
} catch (error) {
  process.stderr.write(
    `codex-lane-notice: skipped (${error instanceof Error ? error.message : String(error)})\n`,
  );
}
