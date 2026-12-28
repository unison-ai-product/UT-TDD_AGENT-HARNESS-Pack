import type { Command } from "commander";
import { type AgentGuardInput, evaluateAgentGuard } from "../runtime/agent-guard.ts";
import { nodeAgentSlotsDeps, recordGuardFire } from "../runtime/agent-slots.ts";
import { nodeCodexSpawnCheck } from "../runtime/codex-model/spawn-check.ts";
import { beginE4GuardReceipt } from "../runtime/e4-guard-receipt.ts";
import { requireRuntimeRepoRoot } from "../runtime/repo-root.ts";
import { parseHookInput } from "./guard-hook-input.ts";

export interface CodexLaneHookDeps {
  readonly readStdin: () => string;
}

/** subagent の起動の検査 (Issue #2939)。 */
export function registerCodexLaneHooks(hook: Command, deps: CodexLaneHookDeps): void {
  hook
    .command("agent-guard")
    .description(
      "PreToolUse(Agent|Task|Codex spawn): enforce generic subagent types, explicit non-fable model, and the latest Codex model; exits: 0=pass, 1=error, 2=blocked",
    )
    .action(() => {
      const repoRoot = requireRuntimeRepoRoot();
      const finishReceipt = beginE4GuardReceipt("agent-guard");
      const input = parseHookInput<AgentGuardInput>(deps.readStdin());
      if (!input) {
        process.stderr.write("[ut-tdd-guard] BLOCK: malformed hook JSON (fail-close)\n");
        process.exitCode = 2;
        return;
      }
      const decision = evaluateAgentGuard(input, {
        allowRaw: process.env.UT_TDD_ALLOW_RAW_AGENT === "1",
        codexSpawn: nodeCodexSpawnCheck(repoRoot),
      });
      if (decision.message) process.stderr.write(`${decision.message}\n`);
      if (decision.code === 0 && input.tool_input?.subagent_type) {
        try {
          recordGuardFire(
            { agentKind: input.tool_input.subagent_type },
            nodeAgentSlotsDeps(repoRoot),
          );
        } catch {
          // Slot telemetry is advisory; guard enforcement already passed.
        }
      }
      finishReceipt?.(input, decision.code, decision.message);
      process.exitCode = decision.code;
    });
}
