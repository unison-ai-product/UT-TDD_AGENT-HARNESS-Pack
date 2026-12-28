import { isClaudeMemoryWakeTarget } from "../runtime/claude-memory-wake.ts";
import { registerClaudeWakeGenerationForSessionStart } from "../runtime/claude-wake-session-start.ts";
import { requireProjectMemoryRoot } from "../runtime/project-memory-root.ts";
import type { SessionHookInput } from "../runtime/session-log.ts";

type ProjectMemoryRoot = ReturnType<typeof requireProjectMemoryRoot>;

/**
 * 受信登録を行い、解決した project root を返す。SessionStart の後続はこれを使い、解決し直さない (#1938)。
 * 登録しない場合と解決に失敗した場合は undefined を返す。登録の失敗は session の開始を止めない。
 */
export function registerClaudeWakeForSessionStart(
  repoRoot: string,
  input: SessionHookInput,
  sessionId?: string,
): ProjectMemoryRoot | undefined {
  if (input.hook_event_name !== "SessionStart" || !sessionId) return undefined;
  if (!isClaudeMemoryWakeTarget(process.env)) return undefined;
  let project: ProjectMemoryRoot | undefined;
  try {
    project = requireProjectMemoryRoot(repoRoot);
    const registration = registerClaudeWakeGenerationForSessionStart({
      repoRoot,
      project,
      sessionId,
      source: input.source,
    });
    if (!registration.ok) {
      process.stderr.write(
        `claude-memory-wake: SessionStart registration failed (${registration.reason})\n`,
      );
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`claude-memory-wake: SessionStart registration failed (${reason})\n`);
  }
  return project;
}
