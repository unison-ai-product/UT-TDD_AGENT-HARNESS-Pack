import { isClaudeMemoryWakeTarget } from "../runtime/claude-memory-wake.ts";
import { registerClaudeWakeGenerationForSessionStart } from "../runtime/claude-wake-session-start.ts";

export function registerClaudeWakeForSessionStart(
  repoRoot: string,
  sessionId?: string,
  source?: string,
): void {
  if (!isClaudeMemoryWakeTarget(process.env) || !sessionId) return;
  try {
    const registration = registerClaudeWakeGenerationForSessionStart({
      repoRoot,
      sessionId,
      source,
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
}
