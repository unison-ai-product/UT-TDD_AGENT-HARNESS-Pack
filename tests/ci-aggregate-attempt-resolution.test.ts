/**
 * #2531 CANDIDATE-U-CISHARD-015: slot-local attempt resolution for Node and
 * Windows aggregates. The resolver follows the frozen #2531 contract and
 * feeds the existing admission checks.
 * Contract: dev/docs/design/harness/L6-function-design/ci-aggregate-attempt-resolution.md
 * and dev/docs/test-design/harness/L7-unit/L7-windows-ci-single-snapshot-test-design.md.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readCiAggregateArtifacts } from "../src/github/ci-aggregate-artifact-reader.ts";
import { admitNodeGenerationAggregate } from "../src/lint/node-generation-ci-policy.ts";
import {
  admitWindowsShardAggregate,
  type WindowsShardAggregateInput,
} from "../src/lint/windows-ci-shard-admission.ts";
import {
  type AggregateName,
  allPairs,
  artifactPrefix,
  bytes,
  current,
  digest,
  evidence,
  laneSlots,
  otherSha,
  pair,
  resolveAggregateSlots,
  runId,
  sha,
  shardSlots,
} from "./support/ci-aggregate-attempt-resolution-fixture.ts";
import { removeTestTree } from "./support/temp-tree.ts";

describe("#2531 CANDIDATE-U-CISHARD-015 aggregate attempt resolver (Green)", () => {
  it("reads and normalizes evidence and success artifacts through the shared reader", () => {
    const root = mkdtempSync(join(tmpdir(), "ci-aggregate-artifacts-"));
    try {
      const evidenceDir = join(root, "windows-shard-1-of-3-run-42-attempt-1-evidence");
      const markerDir = join(root, "windows-shard-1-of-3-run-42-attempt-1-success");
      mkdirSync(evidenceDir);
      mkdirSync(markerDir);
      writeFileSync(join(evidenceDir, "shard-evidence.json"), "evidence");
      writeFileSync(join(markerDir, "aggregate-success.json"), "marker");

      expect(readCiAggregateArtifacts({ root })).toEqual([
        {
          name: "windows-shard-1/3-run-42-attempt-1.evidence.json",
          bytes: Buffer.from("evidence"),
        },
        {
          name: "windows-shard-1/3-run-42-attempt-1.success.json",
          bytes: Buffer.from("marker"),
        },
      ]);
    } finally {
      removeTestTree(root);
    }
  });

  it("selects Node Linux attempt 2 and retained Windows attempt 1 independently", async () => {
    const artifacts = [
      ...pair("node-generation", "linux", 2),
      ...pair("node-generation", "windows", 1),
    ];
    const out = await resolveAggregateSlots(artifacts, current());
    expect(out).toMatchObject({ ok: true });
    expect(out.selected).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ aggregate: "node-generation", slot: "linux", attempt: 2 }),
        expect.objectContaining({ aggregate: "node-generation", slot: "windows", attempt: 1 }),
      ]),
    );
  });

  it("selects Windows lane and shard attempts per slot without changing current run binding", async () => {
    const artifacts = [
      ...allPairs("windows-lane", laneSlots, {
        linux: 1,
        "windows-1": 2,
        "windows-2": 1,
        "windows-3": 1,
      }),
      ...allPairs("windows-shard", shardSlots, { "1/3": 1, "2/3": 2, "3/3": 1 }),
    ];
    const out = await resolveAggregateSlots(artifacts, current());
    expect(out).toMatchObject({ ok: true });
    expect(out.selected).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ aggregate: "windows-lane", slot: "linux", attempt: 1 }),
        expect.objectContaining({ aggregate: "windows-lane", slot: "windows-1", attempt: 2 }),
        expect.objectContaining({ aggregate: "windows-shard", slot: "1/3", attempt: 1 }),
        expect.objectContaining({ aggregate: "windows-shard", slot: "2/3", attempt: 2 }),
      ]),
    );
  });

  it("does not fall back when required needs failed and no current-attempt artifact exists", async () => {
    const artifacts = [
      ...allPairs("windows-lane", laneSlots, {}),
      ...allPairs("windows-shard", shardSlots, {}),
    ];
    for (const targetJob of current().needs.map((entry) => entry.job)) {
      for (const result of ["failure", "cancelled", "skipped"] as const) {
        const needs = current().needs.map((entry) =>
          entry.job === targetJob ? { ...entry, result } : entry,
        );
        const out = await resolveAggregateSlots(artifacts, current({ needs }));
        expect(out, `${targetJob} needs ${result}`).toMatchObject({
          ok: false,
          reason: "attempt_source_unproven",
        });
      }
      const missingNeeds = current().needs.filter((entry) => entry.job !== targetJob);
      const missing = await resolveAggregateSlots(artifacts, current({ needs: missingNeeds }));
      expect(missing, `${targetJob} missing needs result`).toMatchObject({
        ok: false,
        reason: "attempt_source_unproven",
      });
    }
  });

  it("rejects duplicate entries for a required workflow need", async () => {
    const needs = [...current().needs, { job: "harness-check-linux", result: "success" as const }];
    const out = await resolveAggregateSlots([], current({ needs }));
    expect(out).toMatchObject({
      ok: false,
      reason: "attempt_source_unproven",
      affected: ["harness-check-linux"],
    });
  });

  it("does not hide newer evidence that has no matching success marker", async () => {
    const artifacts = [
      ...allPairs("windows-lane", laneSlots, {}),
      ...allPairs("windows-shard", shardSlots, {}),
      {
        name: `${artifactPrefix("windows-shard", "2/3", 2)}.evidence.json`,
        bytes: bytes(evidence("windows-shard", "2/3", 2)),
      },
    ];
    const out = await resolveAggregateSlots(artifacts, current());
    expect(out).toMatchObject({ ok: false, reason: "attempt_source_unproven" });
  });

  it("rejects selected evidence whose run, HEAD, or selected slot attempt does not bind", async () => {
    for (const patch of [{ run_id: "43" }, { head_sha: otherSha }, { run_attempt: 2 }]) {
      const mutated = [
        ...laneSlots.flatMap((slot) =>
          pair("windows-lane", slot, 1, slot === "windows-1" ? patch : {}),
        ),
        ...allPairs("windows-shard", shardSlots, {}),
      ];
      const out = await resolveAggregateSlots(mutated, current());
      expect(out).toMatchObject({ ok: false, reason: "attempt_binding_mismatch" });
    }
  });

  it("rejects a run identifier in the artifact name that disagrees with marker and payload", async () => {
    const artifacts = [
      ...allPairs("windows-lane", laneSlots, {}),
      ...allPairs("windows-shard", shardSlots, {}),
    ].map((artifact) => {
      if (!artifact.name.startsWith(artifactPrefix("windows-lane", "windows-1", 1)))
        return artifact;
      const nextName = artifact.name.replace(`-run-${runId}-`, "-run-43-");
      if (artifact.name.endsWith(".evidence.json")) return { ...artifact, name: nextName };
      const marker = JSON.parse(Buffer.from(artifact.bytes).toString("utf8"));
      return {
        ...artifact,
        name: nextName,
        bytes: bytes({
          ...marker,
          evidence_name: marker.evidence_name.replace(`-run-${runId}-`, "-run-43-"),
        }),
      };
    });
    expect(await resolveAggregateSlots(artifacts, current())).toMatchObject({
      ok: false,
      reason: "attempt_binding_mismatch",
    });
  });

  it("rejects malformed attempt names, bad digest, and missing or duplicate slots", async () => {
    const valid = [
      ...allPairs("windows-lane", laneSlots, {}),
      ...allPairs("windows-shard", shardSlots, {}),
    ];
    const malformed = valid.map((artifact) =>
      artifact.name === `${artifactPrefix("windows-shard", "1/3", 1)}.evidence.json`
        ? { ...artifact, name: `${artifactPrefix("windows-shard", "1/3", "01")}.evidence.json` }
        : artifact,
    );
    expect(await resolveAggregateSlots(malformed, current())).toMatchObject({
      ok: false,
      reason: "malformed_evidence",
    });

    const badDigest = valid.map((artifact) =>
      artifact.name === `${artifactPrefix("windows-shard", "1/3", 1)}.success.json`
        ? {
            ...artifact,
            bytes: bytes({
              ...JSON.parse(Buffer.from(artifact.bytes).toString("utf8")),
              evidence_sha256: "0".repeat(64),
            }),
          }
        : artifact,
    );
    expect(await resolveAggregateSlots(badDigest, current())).toMatchObject({
      ok: false,
      reason: "malformed_evidence",
    });

    const missingSlot = valid.filter(
      (artifact) => !artifact.name.startsWith(`${artifactPrefix("windows-shard", "1/3", 1)}.`),
    );
    expect(await resolveAggregateSlots(missingSlot, current())).toMatchObject({
      ok: false,
      reason: "attempt_source_unproven",
    });
    expect(await resolveAggregateSlots([...valid, valid[0]], current())).toMatchObject({
      ok: false,
      reason: "attempt_source_unproven",
    });
    expect(
      await resolveAggregateSlots([...valid, ...pair("windows-shard", "1/3", 3)], current()),
    ).toMatchObject({ ok: false, reason: "attempt_source_unproven" });
  });

  it("ignores stale doc-lane shard evidence but preserves current-attempt evidence for 014", async () => {
    const docCurrent = current({ windows_lane: "doc" });
    const lanes = allPairs("windows-lane", laneSlots, {});
    const staleShards = allPairs("windows-shard", shardSlots, {});
    const stale = await resolveAggregateSlots([...lanes, ...staleShards], docCurrent);
    expect(stale).toMatchObject({ ok: true });
    expect(stale.selected).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ aggregate: "windows-shard" })]),
    );

    const currentShard = pair("windows-shard", "1/3", 2);
    const currentEvidence = currentShard.map((artifact) => artifact);
    const retained = await resolveAggregateSlots(
      [...lanes, ...staleShards, ...currentEvidence],
      docCurrent,
    );
    expect(retained).toMatchObject({ ok: true });
    expect(retained.selected).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ aggregate: "windows-shard", slot: "1/3", attempt: 2 }),
      ]),
    );
  });

  it("keeps artifact-name identity and numeric attempt ordering strict", async () => {
    const ordered = [
      ...allPairs("windows-lane", laneSlots, {}),
      ...allPairs("windows-shard", shardSlots, {}),
      ...pair("windows-shard", "2/3", 9),
      ...pair("windows-shard", "2/3", 10),
    ].reverse();
    const out = await resolveAggregateSlots(ordered, current({ run_attempt: 10 }));
    expect(out).toMatchObject({ ok: true });
    expect(out.selected).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ aggregate: "windows-shard", slot: "2/3", attempt: 10 }),
      ]),
    );

    const wrongSlotEvidence = bytes(evidence("windows-shard", "2/3", 1));
    const wrongSlot = ordered.map((artifact) => {
      if (artifact.name === `${artifactPrefix("windows-shard", "1/3", 1)}.evidence.json`)
        return { ...artifact, bytes: wrongSlotEvidence };
      if (artifact.name === `${artifactPrefix("windows-shard", "1/3", 1)}.success.json`) {
        const marker = JSON.parse(Buffer.from(artifact.bytes).toString("utf8"));
        return {
          ...artifact,
          bytes: bytes({ ...marker, evidence_sha256: digest(wrongSlotEvidence) }),
        };
      }
      return artifact;
    });
    expect(await resolveAggregateSlots(wrongSlot, current({ run_attempt: 10 }))).toMatchObject({
      ok: false,
      reason: "malformed_evidence",
    });
  });

  it("rejects an attempt 2 marker that points to attempt 1 evidence with a matching digest", async () => {
    const attemptOne = pair("windows-shard", "1/3", 1);
    const attemptOneEvidence = attemptOne.find((artifact) =>
      artifact.name.endsWith(".evidence.json"),
    );
    const attemptTwo = pair("windows-shard", "1/3", 2);
    const attemptTwoMarker = attemptTwo.find((artifact) => artifact.name.endsWith(".success.json"));
    if (!attemptOneEvidence || !attemptTwoMarker) throw new Error("fixture pair is incomplete");
    const crossedMarker = JSON.parse(Buffer.from(attemptTwoMarker.bytes).toString("utf8"));
    const crossAttemptArtifacts = [
      ...allPairs("windows-lane", laneSlots, {}),
      ...allPairs("windows-shard", shardSlots, {}),
      ...attemptTwo.map((artifact) =>
        artifact.name.endsWith(".success.json")
          ? {
              ...artifact,
              bytes: bytes({
                ...crossedMarker,
                evidence_name: attemptOneEvidence.name,
                evidence_sha256: digest(attemptOneEvidence.bytes),
              }),
            }
          : artifact,
      ),
    ];
    expect(await resolveAggregateSlots(crossAttemptArtifacts, current())).toMatchObject({
      ok: false,
    });
  });

  it("passes Node per-slot selected attempts into existing identity and cross-slot checks", async () => {
    const artifacts = [
      ...pair("node-generation", "linux", 2),
      ...pair("node-generation", "windows", 1),
    ];
    const out = await resolveAggregateSlots(artifacts, current());
    expect(out).toMatchObject({ ok: true });
    const selected = out.selected as Array<{ slot: string; attempt: number; evidence: unknown }>;
    const bySlot = Object.fromEntries(selected.map((entry) => [entry.slot, entry]));
    const admission = admitNodeGenerationAggregate({
      evidence: [bySlot.linux?.evidence, bySlot.windows?.evidence],
      expected: { workflow_revision: sha, subject_revision: sha, run_id: runId, run_attempt: 2 },
      selectedAttempts: { linux: 2, windows: 1 },
    } as unknown as Parameters<typeof admitNodeGenerationAggregate>[0]);
    expect(admission).toMatchObject({ ok: true });

    const mismatch = [
      ...pair("node-generation", "linux", 2),
      ...pair("node-generation", "windows", 1, {
        artifact_digest: `sha256:${"d".repeat(64)}`,
      }),
    ];
    const mismatchedResolution = await resolveAggregateSlots(mismatch, current());
    expect(mismatchedResolution).toMatchObject({ ok: true });
    const mismatched = mismatchedResolution.selected as Array<{
      slot: string;
      attempt: number;
      evidence: unknown;
    }>;
    const mismatchedBySlot = Object.fromEntries(mismatched.map((entry) => [entry.slot, entry]));
    expect(
      admitNodeGenerationAggregate({
        evidence: [mismatchedBySlot.linux?.evidence, mismatchedBySlot.windows?.evidence],
        expected: { workflow_revision: sha, subject_revision: sha, run_id: runId, run_attempt: 2 },
        selectedAttempts: { linux: 2, windows: 1 },
      } as unknown as Parameters<typeof admitNodeGenerationAggregate>[0]),
    ).toMatchObject({ ok: false, reason: "evidence-artifact-mismatch" });
  });

  it("passes Windows per-slot attempts to existing admission while retaining current run and HEAD", async () => {
    const artifacts = [
      ...allPairs("windows-lane", laneSlots, {
        linux: 1,
        "windows-1": 2,
        "windows-2": 1,
        "windows-3": 1,
      }),
      ...allPairs("windows-shard", shardSlots, { "1/3": 1, "2/3": 2, "3/3": 1 }),
    ];
    const out = await resolveAggregateSlots(artifacts, current());
    expect(out).toMatchObject({ ok: true });
    const selected = out.selected as Array<{
      aggregate: AggregateName;
      slot: string;
      attempt: number;
      evidence: Record<string, unknown>;
    }>;
    const laneEvidence = selected
      .filter((entry) => entry.aggregate === "windows-lane")
      .map((entry) => entry.evidence);
    const shardEvidence = selected
      .filter((entry) => entry.aggregate === "windows-shard")
      .map((entry) => entry.evidence);
    const selectedAttempts = {
      lane: Object.fromEntries(
        selected
          .filter((entry) => entry.aggregate === "windows-lane")
          .map((entry) => [entry.slot, entry.attempt]),
      ),
      shard: Object.fromEntries(
        selected
          .filter((entry) => entry.aggregate === "windows-shard")
          .map((entry) => [entry.slot, entry.attempt]),
      ),
    };
    const admission = admitWindowsShardAggregate({
      expected: { run_id: runId, run_attempt: 2, head_sha: sha },
      selectedAttempts,
      changedPaths: ["src/cli.ts"],
      laneEvidence,
      shardEvidence,
    } as unknown as WindowsShardAggregateInput);
    expect(admission).toEqual({ ok: true, lane: "full" });
    expect(
      admitWindowsShardAggregate({
        expected: { run_id: runId, run_attempt: 2, head_sha: sha },
        selectedAttempts: {
          ...selectedAttempts,
          lane: { ...selectedAttempts.lane, "windows-1": 1 },
        },
        changedPaths: ["src/cli.ts"],
        laneEvidence,
        shardEvidence,
      } as unknown as WindowsShardAggregateInput),
    ).toMatchObject({ ok: false, reason: "attempt_binding_mismatch" });

    for (const invalid of [
      {},
      { ...selectedAttempts, lane: { ...selectedAttempts.lane, linux: 1, extra: 1 } },
      { ...selectedAttempts, shard: { ...selectedAttempts.shard, "1/3": 0 } },
      { ...selectedAttempts, shard: { ...selectedAttempts.shard, "1/3": 3 } },
    ]) {
      expect(
        admitWindowsShardAggregate({
          expected: { run_id: runId, run_attempt: 2, head_sha: sha },
          selectedAttempts: invalid,
          changedPaths: ["src/cli.ts"],
          laneEvidence,
          shardEvidence,
        } as unknown as WindowsShardAggregateInput),
      ).toMatchObject({ ok: false, reason: "attempt_source_unproven" });
    }
  });

  it("maps selected evidence binding mutants to 007 and keeps doc current shards on 014", async () => {
    const lanes = allPairs("windows-lane", laneSlots, {});
    const stale = allPairs("windows-shard", shardSlots, {});
    const currentShard = pair("windows-shard", "1/3", 2);
    const out = await resolveAggregateSlots(
      [...lanes, ...stale, ...currentShard],
      current({ windows_lane: "doc" }),
    );
    expect(out).toMatchObject({ ok: true });
    const selected = out.selected as Array<{
      aggregate: AggregateName;
      slot: string;
      attempt: number;
      evidence: unknown;
    }>;
    const admission = admitWindowsShardAggregate({
      expected: { run_id: runId, run_attempt: 2, head_sha: sha },
      selectedAttempts: {
        lane: Object.fromEntries(
          selected
            .filter((entry) => entry.aggregate === "windows-lane")
            .map((entry) => [entry.slot, entry.attempt]),
        ),
        shard: Object.fromEntries(
          selected
            .filter((entry) => entry.aggregate === "windows-shard")
            .map((entry) => [entry.slot, entry.attempt]),
        ),
      },
      changedPaths: ["docs/reference/windows-ci.md"],
      laneEvidence: selected
        .filter((entry) => entry.aggregate === "windows-lane")
        .map((entry) => entry.evidence),
      shardEvidence: selected
        .filter((entry) => entry.aggregate === "windows-shard")
        .map((entry) => entry.evidence),
    } as unknown as WindowsShardAggregateInput);
    expect(admission).toMatchObject({ ok: false, reason: "lane_evidence_mismatch" });
  });

  it("preserves the 014 rejection when a well-formed selected lane claims the wrong lane", async () => {
    const lanes = laneSlots.flatMap((slot) =>
      slot === "windows-1"
        ? pair("windows-lane", slot, 1, { lane: "doc" }, { lane: "doc" })
        : pair("windows-lane", slot, 1),
    );
    const shards = allPairs("windows-shard", shardSlots, {});
    const out = await resolveAggregateSlots([...lanes, ...shards], current());
    expect(out).toMatchObject({ ok: true });
    const selected = out.selected as Array<{
      aggregate: AggregateName;
      evidence: unknown;
    }>;
    const admission = admitWindowsShardAggregate({
      expected: { run_id: runId, run_attempt: 2, head_sha: sha },
      selectedAttempts: {
        lane: Object.fromEntries(
          selected
            .filter((entry) => entry.aggregate === "windows-lane")
            .map((entry) => {
              const evidenceValue = entry.evidence as { leg: string; run_attempt: number };
              return [evidenceValue.leg, evidenceValue.run_attempt];
            }),
        ),
        shard: Object.fromEntries(
          selected
            .filter((entry) => entry.aggregate === "windows-shard")
            .map((entry) => {
              const evidenceValue = entry.evidence as { shard: string; run_attempt: number };
              return [evidenceValue.shard, evidenceValue.run_attempt];
            }),
        ),
      },
      changedPaths: ["src/cli.ts"],
      laneEvidence: selected
        .filter((entry) => entry.aggregate === "windows-lane")
        .map((entry) => entry.evidence),
      shardEvidence: selected
        .filter((entry) => entry.aggregate === "windows-shard")
        .map((entry) => entry.evidence),
    } as unknown as WindowsShardAggregateInput);
    expect(admission).toMatchObject({ ok: false, reason: "lane_evidence_mismatch" });
  });
});
