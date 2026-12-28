/** Shared synthetic artifact builders for #2531 CANDIDATE-U-CISHARD-015. */
import { createHash } from "node:crypto";
import { importRepoModule } from "./repo-layout.ts";

export type Artifact = { name: string; bytes: Uint8Array };
export type AggregateName = "node-generation" | "windows-lane" | "windows-shard";

export const sha = "a".repeat(40);
export const otherSha = "b".repeat(40);
export const runId = "42";
export const bytes = (value: unknown): Buffer => Buffer.from(JSON.stringify(value), "utf8");
export const digest = (value: Uint8Array): string =>
  createHash("sha256").update(value).digest("hex");
export const artifactPrefix = (
  aggregate: AggregateName,
  slot: string,
  attempt: string | number,
) => {
  const workflowPrefix =
    aggregate === "node-generation"
      ? `node-generation-${slot}`
      : aggregate === "windows-lane"
        ? `harness-lane-${slot}`
        : `windows-shard-${slot}`;
  return `${workflowPrefix}-run-${runId}-attempt-${attempt}`;
};

export function evidence(
  aggregate: AggregateName,
  slot: string,
  attempt: number,
  patch: Record<string, unknown> = {},
) {
  const binding = { run_id: runId, run_attempt: attempt, head_sha: sha };
  if (aggregate === "node-generation")
    return {
      schema_version: "node-generation-ci.v1",
      lane: slot,
      generation_id: "node-ci-generation-a",
      sealed_generation_id: `sealed-${slot}`,
      artifact_digest: `sha256:${"c".repeat(64)}`,
      subject_revision: sha,
      workflow_revision: sha,
      run_id: binding.run_id,
      run_attempt: binding.run_attempt,
      conclusion: "success",
      ...patch,
    };
  if (aggregate === "windows-lane") return { ...binding, leg: slot, lane: "full", ...patch };
  return { ...binding, shard: slot, file_count: 10, result: "success", ...patch };
}

export function pair(
  aggregate: AggregateName,
  slot: string,
  attempt: number,
  evidencePatch: Record<string, unknown> = {},
  markerPatch: Record<string, unknown> = {},
): Artifact[] {
  const evidenceBytes = bytes(evidence(aggregate, slot, attempt, evidencePatch));
  const base = artifactPrefix(aggregate, slot, attempt);
  return [
    { name: `${base}.evidence.json`, bytes: evidenceBytes },
    {
      name: `${base}.success.json`,
      bytes: bytes({
        schema_version: "ci-aggregate-success.v1",
        aggregate,
        slot,
        run_id: runId,
        run_attempt: attempt,
        head_sha: sha,
        evidence_name: `${base}.evidence.json`,
        evidence_sha256: digest(evidenceBytes),
        ...(aggregate === "node-generation"
          ? { workflow_revision: sha, subject_revision: sha }
          : {}),
        ...(aggregate === "windows-lane" ? { lane: "full" } : {}),
        ...(aggregate === "windows-shard" ? { shard: slot } : {}),
        ...markerPatch,
      }),
    },
  ];
}

export const nodeSlots = ["linux", "windows"] as const;
export const laneSlots = ["linux", "windows-1", "windows-2", "windows-3"] as const;
export const shardSlots = ["1/3", "2/3", "3/3"] as const;

export function current(overrides: Record<string, unknown> = {}) {
  return {
    run_id: runId,
    run_attempt: 2,
    head_sha: sha,
    workflow_revision: sha,
    subject_revision: sha,
    needs: [
      "classify",
      "harness-check-pr-discipline",
      "harness-check-static",
      "harness-check-linux",
      "harness-check-windows",
      "node-generation-linux",
      "node-generation-windows",
    ].map((job) => ({ job, result: "success" })),
    windows_lane: "full",
    ...overrides,
  };
}

// Dynamic loading keeps this Red suite independent of the not-yet-added
// resolver module while still failing by its contract assertions in Red.
export async function resolveAggregateSlots(
  artifacts: readonly Artifact[],
  context: unknown,
): Promise<Record<string, unknown>> {
  const implementation = (await importRepoModule(
    "src/github/ci-aggregate-attempt-resolution.ts",
  )) as { resolveAggregateSlots: (a: readonly Artifact[], c: unknown) => Record<string, unknown> };
  return implementation.resolveAggregateSlots(artifacts, context);
}

export function allPairs(
  aggregate: AggregateName,
  slots: readonly string[],
  attempts: Record<string, number>,
) {
  return slots.flatMap((slot) => pair(aggregate, slot, attempts[slot] ?? 1));
}
