import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  attemptsFromSessionEvents,
  evaluateAttemptEscalation,
  renderEscalationSignals,
  selectPrecedingSessionFile,
} from "../runtime/attempt-escalation.ts";
import { parseSessionEvents, safeName } from "../runtime/session-log.ts";

/** Derive the previous session's escalation surface from its log, fail-open. */
export function attemptEscalationBlock(repoRoot: string, currentSessionId?: string): string {
  try {
    const dir = join(repoRoot, ".ut-tdd", "logs", "session");
    if (!existsSync(dir)) return "";
    const files = readdirSync(dir)
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => ({ name, mtimeMs: statSync(join(dir, name)).mtimeMs }));
    const currentName = currentSessionId ? `${safeName(currentSessionId)}.jsonl` : undefined;
    const preceding = selectPrecedingSessionFile(files, currentName);
    if (!preceding) return "";
    const events = parseSessionEvents(readFileSync(join(dir, preceding), "utf8"));
    return renderEscalationSignals(evaluateAttemptEscalation(attemptsFromSessionEvents(events)));
  } catch {
    return "";
  }
}
