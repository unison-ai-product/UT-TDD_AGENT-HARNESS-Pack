import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyzeGithubCiPolicy,
  loadGithubCiPolicyDocs,
  resolveGithubCiRuntimeProfile,
} from "../src/lint/github-ci-policy.ts";
import { BUILTIN_GITHUB_TEMPLATES } from "../src/setup/templates.ts";

const workflowPath = join(process.cwd(), ".github", "workflows", "harness-check.yml");
const workflow = readFileSync(workflowPath, "utf8");
const shardIndex = "$" + "{{ steps.shard-evidence.outputs.index }}";
const runnerTemp = "$" + "{{ runner.temp }}";
const downstreamFull = "$" + "{{ needs.classify.outputs.lane == 'full' }}";

function replaceRequired(source: string, from: string, to: string): string {
  if (!source.includes(from)) throw new Error(`workflow fixture is missing: ${from}`);
  return source.replace(from, to);
}

function analyze(workflowContent: string) {
  const docs = loadGithubCiPolicyDocs({
    repoRoot: process.cwd(),
    runtimeProfile: resolveGithubCiRuntimeProfile(process.cwd()),
    setupBuiltinWorkflow: BUILTIN_GITHUB_TEMPLATES["common/harness-check.yml"],
  }).map((doc) => (doc.role === "runtime" ? { ...doc, content: workflowContent } : doc));
  return analyzeGithubCiPolicy(docs);
}

describe("U-CIPOL-021 derived aggregate manifest rejections", () => {
  it("rejects a changed aggregate success marker slot binding", () => {
    const changedSlot = replaceRequired(
      workflow,
      `CI_AGGREGATE_SLOT: ${shardIndex}/3`,
      "CI_AGGREGATE_SLOT: 1/3",
    );
    expect(analyze(changedSlot).violations).toContainEqual({
      file: ".github/workflows/harness-check.yml",
      profile: "source",
      reason: "missing_runtime_leg",
      detail:
        "jobs.harness-check-windows.steps must exactly match the ordered canonical semantic manifest",
    });
  });

  it("rejects hiding a required lane success marker behind full-only", () => {
    const changed = replaceRequired(
      workflow,
      "      - name: write Linux harness lane aggregate success marker\n        env:",
      `      - name: write Linux harness lane aggregate success marker\n        if: ${downstreamFull}\n        env:`,
    );
    expect(
      analyze(changed).violations.some(
        (violation) =>
          violation.reason === "forbidden_lane_skip_step" &&
          violation.detail.includes("write Linux harness lane aggregate success marker"),
      ),
    ).toBe(true);
  });

  it("rejects a no-op command on the full-only Windows shard marker", () => {
    const from = `          CI_AGGREGATE_SLOT: ${shardIndex}/3\n          CI_AGGREGATE_EVIDENCE_FILE: ${runnerTemp}/shard-evidence.json\n          CI_AGGREGATE_SUCCESS_FILE: ${runnerTemp}/shard-success.json\n        run: node dev/scripts/ci-unit-done.mjs`;
    const changed = replaceRequired(
      workflow,
      from,
      from.replace("run: node dev/scripts/ci-unit-done.mjs", "run: echo success"),
    );
    expect(
      analyze(changed).violations.some(
        (violation) =>
          violation.reason === "forbidden_lane_skip_step" &&
          violation.detail.includes("write Windows shard aggregate success marker"),
      ),
    ).toBe(true);
  });

  it("rejects aggregate artifact downloads without run/attempt identity", () => {
    const changed = replaceRequired(
      workflow,
      "pattern: node-generation-*-run-*-attempt-*",
      "pattern: node-generation-*",
    );
    expect(analyze(changed).violations.map((violation) => violation.reason)).toContain(
      "missing_aggregate_result_guard",
    );
  });
});
