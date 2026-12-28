/**
 * 残ったプロセスの回収 (reap) の片付けの手順 (issue #1459)。
 * 契約: dev/docs/design/harness/L6-function-design/process-reap.md §6、§9。
 * OS への作用は全て deps (port) 越しに行い、例外を投げない。
 */
import {
  classifyLiveness,
  type ProcessIdentity,
  type ProcessTable,
  planReap,
  type ReapPlan,
  type RegistryRead,
} from "./process-reap.ts";

export type TerminateResult =
  | "terminated"
  | "absent"
  | "identity_mismatch"
  | "protected"
  | "failed";

export interface ApplyReapDeps {
  observeTable(): ProcessTable;
  readRegistry(): RegistryRead[];
  terminateIfIdentity(target: ProcessIdentity, hostImages: string[]): TerminateResult;
  appendAudit(line: Record<string, unknown>): boolean;
  removeEntry(file: string): boolean;
  acquireLock(): "acquired" | "busy";
  releaseLock(): void;
  now(): string;
  selfPid: number;
}

export interface ApplyReapInput {
  platform: NodeJS.Platform;
  repoPaths: string[];
  hostImages: string[];
  suspectImages: string[];
}

export type ReapOutcome = "reaped" | "partial" | "skipped" | "archived";
export interface AppliedEntry {
  entryId: string;
  outcome: ReapOutcome;
  reason: string | null;
  results: { pid: number; result: TerminateResult }[];
}
export type ReapApplyResult =
  | { kind: "busy" }
  | { kind: "done"; plan: ReapPlan; applied: AppliedEntry[] };

/** 現在の表と記録から計画を立てる (報告と --apply の両方が使う)。 */
export function planFromDeps(input: ApplyReapInput, deps: ApplyReapDeps): ReapPlan {
  return planReap({
    entries: safe(() => deps.readRegistry(), []),
    table: safe(() => deps.observeTable(), { kind: "query_failed", reason: "observe_threw" }),
    self: { pid: deps.selfPid },
    repoPaths: input.repoPaths,
    hostImages: input.hostImages,
    suspectImages: input.suspectImages,
  });
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/** §6.2 の手順。lock → 再観測 → 意図の記録 → 1 つずつ停止 → 確認 → 結果の記録。 */
export function applyReap(input: ApplyReapInput, deps: ApplyReapDeps): ReapApplyResult {
  if (safe(() => deps.acquireLock(), "busy" as const) !== "acquired") return { kind: "busy" };
  try {
    const plan = planFromDeps(input, deps);
    const reads = new Map(safe(() => deps.readRegistry(), []).map((r) => [r.file, r]));
    const applied: AppliedEntry[] = [];
    const audit = (line: Record<string, unknown>) =>
      safe(() => deps.appendAudit({ at: deps.now(), ...line }), false);
    for (const finding of plan.registered) {
      const entryId = finding.entryId ?? finding.file;
      if (finding.status === "ended") {
        const read = reads.get(finding.file);
        const entry = read?.result.kind === "ok" ? read.result.entry : null;
        if (!entry || !audit({ phase: "archive", entry })) {
          applied.push({ entryId, outcome: "skipped", reason: "audit_failed", results: [] });
          continue;
        }
        const removed = safe(() => deps.removeEntry(finding.file), false);
        applied.push({
          entryId,
          outcome: removed ? "archived" : "skipped",
          reason: removed ? null : "remove_failed",
          results: [],
        });
        continue;
      }
      if (finding.status !== "orphan") continue;
      if (input.platform !== "win32") {
        applied.push({ entryId, outcome: "skipped", reason: "platform_unproven", results: [] });
        continue;
      }
      if (!audit({ phase: "intent", entryId, kind: finding.kind, victims: finding.victims })) {
        applied.push({ entryId, outcome: "skipped", reason: "audit_failed", results: [] });
        continue;
      }
      const results = finding.victims.map((victim) => ({
        pid: victim.pid,
        result: safe(
          () => deps.terminateIfIdentity(victim, input.hostImages),
          "failed" as TerminateResult,
        ),
      }));
      const after = safe(() => deps.observeTable(), {
        kind: "query_failed",
        reason: "observe_threw",
      } as ProcessTable);
      const allStopped =
        results.every((r) => r.result === "terminated" || r.result === "absent") &&
        finding.victims.every((v) => classifyLiveness(v, after) === "dead");
      const removed = allStopped && safe(() => deps.removeEntry(finding.file), false);
      const outcome: ReapOutcome = removed ? "reaped" : "partial";
      applied.push({
        entryId,
        outcome,
        reason: removed ? null : allStopped ? "remove_failed" : "survivor_or_unverified",
        results,
      });
      audit({ phase: "outcome", entryId, outcome, results });
    }
    return { kind: "done", plan, applied };
  } finally {
    safe(() => deps.releaseLock(), undefined);
  }
}
