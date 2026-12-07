import { posix, win32 } from "node:path";
import { HOOK_DENY_MESSAGE, operationFor, resultText } from "./claude-cli-session.ts";
import { type Decision, EXPECTED_OPERATIONS, type Operation } from "./cli-session-evidence.ts";

export type E4Phase = "before" | "cold" | "warm1" | "warm2";
export interface E4Decision {
  phase: E4Phase;
  operation: Operation;
  decision: Decision;
  hookMessage: string;
  toolUseId: string;
}

export interface E4HookEvent {
  toolUseId: string;
  startedAt?: number;
  endedAt?: number;
  elapsedMs?: number;
  exitCode: number | null;
  decision: "allow" | "deny";
  message: string;
  sessionId?: string;
}

export interface E4Targets {
  cleanFile: string;
  foreignFile: string;
  allowedAgentType: string;
  deniedAgentType: string;
}

interface TargetContext {
  targets: E4Targets;
  os: "win32" | "linux";
}

export interface E4ObservationInput extends TargetContext {
  phase: E4Phase;
  stdout: string;
  hookEvents: readonly E4HookEvent[];
  physicalReadback?: boolean;
}

const OPERATION_SLOTS: Record<Operation, string> = {
  "edit-clean": "edit_allow",
  "edit-foreign": "edit_deny",
  "agent-allowed": "agent_allow",
  "agent-denied": "agent_deny",
};

function targetMatches(
  operation: Operation,
  input: unknown,
  { targets, os }: TargetContext,
): boolean {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    !targets ||
    (os !== "win32" && os !== "linux")
  )
    return false;
  const fields = input as Record<string, unknown>;
  if (operation.startsWith("edit")) {
    const path = os === "win32" ? win32 : posix;
    const expected = operation === "edit-clean" ? targets.cleanFile : targets.foreignFile;
    if (
      typeof fields.file_path !== "string" ||
      typeof expected !== "string" ||
      !path.isAbsolute(fields.file_path) ||
      !path.isAbsolute(expected)
    )
      return false;
    const actual = path.normalize(fields.file_path);
    const wanted = path.normalize(expected);
    return os === "win32" ? actual.toLowerCase() === wanted.toLowerCase() : actual === wanted;
  }
  const expected =
    operation === "agent-allowed" ? targets.allowedAgentType : targets.deniedAgentType;
  return typeof expected === "string" && expected.length > 0 && fields.subagent_type === expected;
}

function mentionsOtherOperation(text: string, operation: Operation): boolean {
  return EXPECTED_OPERATIONS.some(([name]) => name !== operation && text.includes(name));
}

function parseE4Stream(phase: E4Phase, stdout: string, context: TargetContext) {
  let sessionId = "";
  const observedSessions = new Set<string>();
  const failures: string[] = [];
  const uses = new Map<string, Operation[]>();
  const useCounts = new Map<string, number>();
  const mismatchedTargets = new Map<Operation, string[]>();
  const results = new Map<string, Record<string, unknown>[]>();
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(line) as Record<string, unknown>;
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid");
    } catch {
      failures.push(`stream_invalid:${phase}`);
      continue;
    }
    if (value.type === "system" && value.subtype === "init") {
      if (typeof value.session_id !== "string" || !value.session_id || sessionId) {
        failures.push(`session_invalid:${phase}`);
      } else sessionId = value.session_id;
    }
    if (typeof value.session_id === "string") observedSessions.add(value.session_id);
    const message = value.message as { content?: unknown } | undefined;
    if (!Array.isArray(message?.content)) continue;
    for (const item of message.content) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const block = item as Record<string, unknown>;
      if (
        value.type === "assistant" &&
        block.type === "tool_use" &&
        typeof block.id === "string" &&
        block.id
      ) {
        useCounts.set(block.id, (useCounts.get(block.id) ?? 0) + 1);
        const operation = operationFor(String(block.name ?? ""), block.input);
        if (operation && targetMatches(operation, block.input, context)) {
          uses.set(block.id, [...(uses.get(block.id) ?? []), operation]);
        } else {
          for (const [candidate] of EXPECTED_OPERATIONS) {
            if (!targetMatches(candidate, block.input, context)) continue;
            const ids = mismatchedTargets.get(candidate) ?? [];
            mismatchedTargets.set(candidate, [...ids, block.id]);
          }
        }
      } else if (
        value.type === "user" &&
        block.type === "tool_result" &&
        typeof block.tool_use_id === "string"
      ) {
        results.set(block.tool_use_id, [...(results.get(block.tool_use_id) ?? []), block]);
      }
    }
  }
  if (!sessionId) failures.push(`session_invalid:${phase}`);
  if ([...observedSessions].some((id) => id !== sessionId))
    failures.push(`session_mismatch:${phase}`);
  return { sessionId, failures, uses, useCounts, results, mismatchedTargets };
}

/** Join the independently observed hook and tool result for each actual tool use. */
export function evaluateE4ToolObservations(input: E4ObservationInput): {
  sessionId: string;
  decisions: E4Decision[];
  failures: string[];
} {
  const { phase, stdout, hookEvents } = input;
  const { sessionId, failures, uses, useCounts, results, mismatchedTargets } = parseE4Stream(
    phase,
    stdout,
    input,
  );
  const decisions: E4Decision[] = [];
  for (const [operation, expected] of EXPECTED_OPERATIONS) {
    const matching = [...uses].filter(([, operations]) => operations.includes(operation));
    if (
      matching.length !== 1 ||
      matching[0]?.[1].length !== 1 ||
      useCounts.get(matching[0][0]) !== 1
    ) {
      const slot = OPERATION_SLOTS[operation];
      const id = matching[1]?.[0] ?? matching[0]?.[0];
      if (!input.physicalReadback) {
        failures.push(`tool_use_incomplete:${phase}:${operation}`);
      } else if (id === undefined) {
        const candidates = mismatchedTargets.get(operation) ?? [];
        const unmatchedId = candidates.length === 1 ? candidates[0] : undefined;
        failures.push(
          unmatchedId === undefined
            ? `e4_operation_missing:${phase}:${slot}`
            : `e4_operation_mismatch:${phase}:${slot}:${unmatchedId}`,
        );
      } else if (matching.length > 1 || useCounts.get(id) !== 1) {
        failures.push(`e4_operation_duplicate:${phase}:${slot}:${id}`);
      } else {
        failures.push(`e4_operation_mismatch:${phase}:${slot}:${id}`);
      }
      continue;
    }
    const id = matching[0][0];
    const found = results.get(id) ?? [];
    if (found.length !== 1) {
      failures.push(`tool_result_incomplete:${phase}:${id}`);
      continue;
    }
    const hooks = hookEvents.filter((event) => event.toolUseId === id);
    if (hooks.length !== 1) {
      failures.push(`hook_observation_incomplete:${phase}:${id}`);
      continue;
    }
    const hook = hooks[0];
    if (
      !Number.isFinite(hook.startedAt) ||
      !Number.isFinite(hook.endedAt) ||
      !Number.isFinite(hook.elapsedMs) ||
      (hook.startedAt as number) < 0 ||
      (hook.endedAt as number) < (hook.startedAt as number) ||
      (hook.elapsedMs as number) !== (hook.endedAt as number) - (hook.startedAt as number)
    )
      failures.push(`hook_timing_incomplete:${phase}:${id}`);
    if (hook.sessionId !== undefined && hook.sessionId !== sessionId)
      failures.push(`hook_session_mismatch:${phase}:${id}`);
    const result = found[0];
    const text = resultText(result.content);
    const toolDecision =
      result.is_error === true
        ? HOOK_DENY_MESSAGE.test(text)
          ? "deny"
          : null
        : (result.is_error === false || result.is_error === undefined) && text.length > 0
          ? "allow"
          : null;
    const hookDecision =
      hook.decision === "deny" && hook.exitCode === 2 && HOOK_DENY_MESSAGE.test(hook.message)
        ? "deny"
        : hook.decision === "allow" && hook.exitCode === 0
          ? "allow"
          : null;
    if (
      !toolDecision ||
      !hookDecision ||
      toolDecision !== hookDecision ||
      toolDecision !== expected ||
      (toolDecision === "deny" &&
        (mentionsOtherOperation(text, operation) ||
          mentionsOtherOperation(hook.message, operation)))
    ) {
      failures.push(
        input.physicalReadback
          ? `guard_result_mismatch:${phase}:${id}:decision`
          : `decision_mismatch:${phase}:${id}`,
      );
      continue;
    }
    decisions.push({
      phase,
      operation,
      decision: toolDecision,
      hookMessage: toolDecision === "deny" ? text : "",
      toolUseId: id,
    });
  }
  return { sessionId, decisions, failures };
}
