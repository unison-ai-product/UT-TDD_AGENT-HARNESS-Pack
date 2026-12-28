import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { ensureDir } from "../shared/fs.ts";
import { activateClaudeWakeGeneration } from "./claude-wake-generation-upgrade.ts";
import { runtimeSourceRevision } from "./claude-wake-runtime-source-revision.ts";
import { requireProjectMemoryRoot } from "./project-memory-root.ts";

/** Register this Claude GUI session before the SessionStart surfaces run. */
export function registerClaudeWakeGenerationForSessionStart(input: {
  repoRoot: string;
  /** 解決済みの project root。渡せば解決し直さない (#1938)。 */
  project?: ReturnType<typeof requireProjectMemoryRoot>;
  sessionId: string;
  source?: string;
}): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const project = input.project ?? requireProjectMemoryRoot(input.repoRoot);
  const root = join(project.runtimeBusRoot, "claude-memory-wake");
  ensureDir(root, { recursive: true });
  const activation = activateClaudeWakeGeneration({
    root,
    sessionId: input.sessionId,
    source: input.source,
    initiator: "session-start",
    workspaceId: project.projectNamespace,
    generation: `${process.pid}:${Date.now()}`,
    runtimeSourceRevision: runtimeSourceRevision(),
    leaseToken: randomBytes(32).toString("hex"),
  });
  return activation.ok ? { ok: true } : activation;
}
