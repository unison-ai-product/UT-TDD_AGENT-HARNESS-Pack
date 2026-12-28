/**
 * `memory add --notify-claude` の発行処理 (Pack#46、issue #1062)。
 * 契約: dev/docs/design/harness/L6-function-design/notification-kind.md §2。
 * noticeKind の検査は writeMemory より前に呼ぶ (memory 本体だけが書かれて通知が失敗する状態を作らない)。
 */
import type { MemoryEntry } from "../memory/index.ts";
import { buildClaudeProviderInboxEntry } from "../runtime/claude-memory-wake.ts";
import type { NoticeKind } from "../runtime/claude-notice-kind.ts";
import { publishClaudeNotice } from "../runtime/claude-status-notice.ts";
import { detectMode } from "../runtime/detect.ts";
import { requireProjectMemoryRoot } from "../runtime/project-memory-root.ts";
import { resolveRuntimeSessionId } from "../skill-engine/recommend.ts";

/** 省略は action。action / status 以外は notice_kind_invalid (何も書かない)。 */
export function parseNoticeKindOption(raw: string | undefined): NoticeKind {
  if (raw === undefined || raw === "action") return "action";
  if (raw === "status") return "status";
  throw new Error("notice_kind_invalid");
}

export function notifyClaudeFromMemory(input: {
  repoRoot: string;
  projectId: string;
  memory: MemoryEntry;
  operationId: string;
  noticeKind: NoticeKind;
}): string {
  const originRuntime = detectMode().currentRuntime === "claude" ? "system" : "codex";
  // Implicit destinations use the project lane so an action survives an absent
  // receiver and /clear. A later Claude session claims it through the same inbox CAS.
  const project = requireProjectMemoryRoot(input.repoRoot);
  if (project.projectId !== input.projectId) throw new Error("claude_provider_project_id_mismatch");
  const workspaceId = project.projectNamespace;
  const entry = buildClaudeProviderInboxEntry({
    memory: input.memory,
    projectId: input.projectId,
    operationId: input.operationId,
    workspaceId,
    producer: {
      provider: originRuntime === "codex" ? "codex" : "claude",
      sessionId: resolveRuntimeSessionId(),
    },
    // status remains lane-addressed per §4.3; implicit action is also project-lane addressed for recovery.
    target: { scope: "lane", provider: "claude" },
    noticeKind: input.noticeKind,
  });
  return publishClaudeNotice(input.repoRoot, entry);
}
