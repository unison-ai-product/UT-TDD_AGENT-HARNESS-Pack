import { describe, expect, it } from "vitest";
import { createGhPrMergePorts } from "../src/feedback/review-merge-gate.ts";
import { openGhView } from "./support/review-merge-gate-fixture.ts";

const rollupFacts = (statusCheckRollup: unknown[]) => {
  const output = JSON.stringify({ ...openGhView, statusCheckRollup });
  const exec = ((..._args: unknown[]) => output) as never;
  return createGhPrMergePorts({ execFileSync: exec }).getPullRequest(465);
};

const checkRun = {
  __typename: "CheckRun",
  workflowName: "harness-check",
  name: "harness-check-linux",
  status: "COMPLETED",
  conclusion: "SUCCESS",
  startedAt: "2026-12-11T08:00:00Z",
  completedAt: "2026-12-11T08:05:00Z",
  detailsUrl: "https://github.com/o/r/actions/runs/1/job/1",
};

describe("merge gate の check entry 型ごとの green 判定 (#2598)", () => {
  it("CANDIDATE-U-RVMGSC-001: commit status (StatusContext) は state で green を判定する", () => {
    const status = (state: string) => ({
      __typename: "StatusContext",
      context: "harness-policy",
      state,
      startedAt: "2026-12-11T08:30:22Z",
    });
    expect(rollupFacts([status("SUCCESS")]).checksGreen).toBe(true);
    expect(rollupFacts([checkRun, status("SUCCESS")]).checksGreen).toBe(true);
    for (const state of ["PENDING", "FAILURE", "ERROR", "EXPECTED"]) {
      expect(rollupFacts([checkRun, status(state)]).checksGreen).toBe(false);
    }
    expect(rollupFacts([{ __typename: "StatusContext", context: "x" }]).checksGreen).toBe(false);
    expect(
      rollupFacts([{ __typename: "StatusContext", context: "x", conclusion: "SUCCESS" }])
        .checksGreen,
    ).toBe(false);
  });

  it("CANDIDATE-U-RVMGSC-002: 未知の __typename は SUCCESS でも checksGreen=false とする", () => {
    const other = { __typename: "Other", name: "x", conclusion: "SUCCESS", state: "SUCCESS" };
    expect(rollupFacts([other]).checksGreen).toBe(false);
    expect(rollupFacts([checkRun, other]).checksGreen).toBe(false);
    expect(rollupFacts([{ name: "x", conclusion: "SUCCESS" }]).checksGreen).toBe(false);
  });

  it("CANDIDATE-U-RVMGSC-003: CheckRun は conclusion だけ、StatusContext は state だけで判定する", () => {
    const mixedCheckRun = { ...checkRun, conclusion: "FAILURE", state: "SUCCESS" };
    expect(rollupFacts([mixedCheckRun]).checksGreen).toBe(false);
    expect(rollupFacts([checkRun, mixedCheckRun]).checksGreen).toBe(false);
    const { conclusion: _omitted, ...noConclusion } = checkRun;
    expect(rollupFacts([{ ...noConclusion, state: "SUCCESS" }]).checksGreen).toBe(false);
    const mixedStatus = {
      __typename: "StatusContext",
      context: "harness-policy",
      state: "FAILURE",
      conclusion: "SUCCESS",
    };
    expect(rollupFacts([mixedStatus]).checksGreen).toBe(false);
  });
});
