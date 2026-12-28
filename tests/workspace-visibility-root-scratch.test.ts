import { describe, expect, it } from "vitest";
import {
  classifyWorkspaceRootScratch,
  type WorkspaceVisibilityEntryObservation,
} from "../src/runtime/workspace-visibility-root-scratch.ts";

const now = new Date("2026-12-11T12:00:00.000Z");

function entry(
  relativePath: string,
  overrides: Partial<WorkspaceVisibilityEntryObservation> = {},
): WorkspaceVisibilityEntryObservation {
  return {
    relativePath,
    ignoreState: "not_ignored",
    mtimeMs: Date.parse("2026-12-11T11:00:00.000Z"),
    ...overrides,
  };
}

const policy = {
  rootAllowlist: new Set(["src", "tests"]),
  isKnownScratchPath: (relativePath: string) =>
    relativePath.startsWith(".tmp-") || relativePath.includes("/.tmp-"),
  maxPathSamples: 10,
};

describe("workspace visibility root/scratch classification", () => {
  it("CANDIDATE-U-WSVIS-007: root-stray considers direct non-ignored children only", () => {
    const entries = [
      entry("loose.txt"),
      entry("nested/loose.txt"),
      entry("ignored.txt", { ignoreState: "ignored" }),
      entry("src"),
    ];
    const before = structuredClone(entries);

    const result = classifyWorkspaceRootScratch({ entries, now, policy });

    expect(result.root_stray).toEqual({
      status: "observed",
      count: 1,
      observedCount: 4,
      sample: [{ relativePath: "loose.txt", ageMs: 60 * 60 * 1000 }],
      omittedCount: 0,
      reasonCodes: [],
    });
    expect(result.scratch_residue.count).toBe(0);
    expect(result.local_only).toMatchObject({ status: "observed", count: 1, observedCount: 4 });
    expect(JSON.stringify(result)).not.toContain("ignored.txt");
    expect(entries).toEqual(before);
  });

  it("CANDIDATE-U-WSVIS-008: known scratch wins over root-stray and unknown names stay stray", () => {
    const entries = [entry(".tmp-pr-review"), entry("nested/.tmp-review"), entry("tmp-unknown")];

    const result = classifyWorkspaceRootScratch({ entries, now, policy });

    expect(result.scratch_residue).toEqual({
      status: "observed",
      count: 2,
      observedCount: 3,
      sample: [
        { relativePath: ".tmp-pr-review", ageMs: 60 * 60 * 1000 },
        { relativePath: "nested/.tmp-review", ageMs: 60 * 60 * 1000 },
      ],
      omittedCount: 0,
      reasonCodes: [],
    });
    expect(result.root_stray.sample.map((finding) => finding.relativePath)).toEqual([
      "tmp-unknown",
    ]);
    expect(result.root_stray).toEqual({
      status: "observed",
      count: 1,
      observedCount: 3,
      sample: [{ relativePath: "tmp-unknown", ageMs: 60 * 60 * 1000 }],
      omittedCount: 0,
      reasonCodes: [],
    });
    expect(result.root_stray.count + result.scratch_residue.count).toBe(3);
  });

  it("CANDIDATE-U-WSVIS-016: unallowlisted root scratch is counted only as scratch", () => {
    const result = classifyWorkspaceRootScratch({
      entries: [entry(".tmp-root")],
      now,
      policy,
    });

    expect(result.scratch_residue).toMatchObject({
      status: "observed",
      count: 1,
      sample: [{ relativePath: ".tmp-root", ageMs: 60 * 60 * 1000 }],
    });
    expect(result.root_stray).toMatchObject({ status: "observed", count: 0, sample: [] });
  });

  it("unknown ignore status is not promoted to root-stray or scratch visibility", () => {
    const result = classifyWorkspaceRootScratch({
      entries: [entry(".tmp-not-classifiable", { ignoreState: "unknown" })],
      now,
      policy,
    });

    expect(result.root_stray).toMatchObject({
      status: "unknown",
      count: 0,
      sample: [],
      reasonCodes: ["ignore_status_unknown"],
    });
    expect(result.scratch_residue).toMatchObject({
      status: "unknown",
      count: 0,
      sample: [],
      reasonCodes: ["ignore_status_unknown"],
    });
    expect(result.local_only).toMatchObject({
      status: "unknown",
      count: 0,
      reasonCodes: ["ignore_status_unknown"],
    });
    expect(JSON.stringify(result)).not.toContain(".tmp-not-classifiable");
  });

  it("preserves a POSIX backslash as filename data instead of a path separator", () => {
    const result = classifyWorkspaceRootScratch({
      entries: [entry("loose\\name")],
      now,
      policy,
    });

    expect(result.root_stray).toMatchObject({
      status: "observed",
      count: 1,
      sample: [{ relativePath: "loose\\name", ageMs: 60 * 60 * 1000 }],
    });
  });

  it("fails closed when the collector supplies duplicate canonical paths", () => {
    const result = classifyWorkspaceRootScratch({
      entries: [entry(".tmp-duplicate"), entry(".tmp-duplicate")],
      now,
      policy,
    });

    expect(result.scratch_residue).toMatchObject({
      status: "unknown",
      count: 0,
      sample: [],
      observedCount: 2,
      reasonCodes: ["duplicate_path_observation"],
    });
    expect(result.root_stray.reasonCodes).toContain("duplicate_path_observation");
    expect(result.local_only.reasonCodes).toContain("duplicate_path_observation");
    expect(JSON.stringify(result)).not.toContain(".tmp-duplicate");
  });

  it("keeps missing mtime and unavailable observation time unknown", () => {
    const missingMtime = classifyWorkspaceRootScratch({
      entries: [
        entry("loose.txt", { mtimeMs: undefined }),
        entry(".tmp-old", { mtimeMs: undefined }),
      ],
      now,
      policy,
    });
    expect(missingMtime.root_stray).toEqual({
      status: "unknown",
      count: 1,
      observedCount: 2,
      sample: [{ relativePath: "loose.txt", ageMs: null }],
      omittedCount: 0,
      reasonCodes: ["mtime_unavailable"],
    });
    expect(missingMtime.scratch_residue).toMatchObject({
      status: "unknown",
      count: 1,
      sample: [{ relativePath: ".tmp-old", ageMs: null }],
      reasonCodes: ["mtime_unavailable"],
    });

    const unavailableNow = classifyWorkspaceRootScratch({
      entries: [entry("loose.txt")],
      now: new Date(Number.NaN),
      policy,
    });
    expect(unavailableNow.observedAt).toBe("unknown");
    expect(unavailableNow.root_stray).toMatchObject({
      status: "unknown",
      count: 1,
      sample: [{ relativePath: "loose.txt", ageMs: null }],
      reasonCodes: ["mtime_unavailable", "now_unavailable"],
    });
  });

  it("keeps invalid sample policy unknown and reports the omitted finding", () => {
    const result = classifyWorkspaceRootScratch({
      entries: [entry("loose.txt")],
      now,
      policy: { ...policy, maxPathSamples: -1 },
    });

    expect(result.root_stray).toEqual({
      status: "unknown",
      count: 1,
      observedCount: 1,
      sample: [],
      omittedCount: 1,
      reasonCodes: ["policy_invalid"],
    });
  });

  it("keeps malformed relative paths and unavailable scratch policy unknown", () => {
    const invalidPath = classifyWorkspaceRootScratch({
      entries: [entry("../outside.txt")],
      now,
      policy,
    });
    expect(invalidPath.root_stray).toMatchObject({
      status: "unknown",
      count: 0,
      sample: [],
      reasonCodes: ["relative_path_invalid"],
    });
    expect(invalidPath.scratch_residue.reasonCodes).toContain("relative_path_invalid");

    const unavailableScratchPolicy = classifyWorkspaceRootScratch({
      entries: [entry(".tmp-policy")],
      now,
      policy: {
        ...policy,
        isKnownScratchPath: () => {
          throw new Error("policy unavailable");
        },
      },
    });
    expect(unavailableScratchPolicy.scratch_residue).toMatchObject({
      status: "unknown",
      count: 0,
      sample: [],
      reasonCodes: ["scratch_policy_unavailable"],
    });
    expect(unavailableScratchPolicy.root_stray.reasonCodes).toContain("scratch_policy_unavailable");
  });

  it("preserves full count and omittedCount when the sample is truncated", () => {
    const result = classifyWorkspaceRootScratch({
      entries: [entry("loose-a.txt"), entry("loose-b.txt"), entry("loose-c.txt")],
      now,
      policy: { ...policy, maxPathSamples: 1 },
    });

    expect(result.root_stray).toEqual({
      status: "observed",
      count: 3,
      observedCount: 3,
      sample: [{ relativePath: "loose-a.txt", ageMs: 60 * 60 * 1000 }],
      omittedCount: 2,
      reasonCodes: [],
    });
  });

  it("clamps a future mtime to zero age", () => {
    const result = classifyWorkspaceRootScratch({
      entries: [entry("loose.txt", { mtimeMs: now.getTime() + 5_000 })],
      now,
      policy,
    });

    expect(result.root_stray).toMatchObject({
      status: "observed",
      count: 1,
      sample: [{ relativePath: "loose.txt", ageMs: 0 }],
      reasonCodes: [],
    });
  });
});
