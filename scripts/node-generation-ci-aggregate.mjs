import { resolve } from "node:path";
import { admitNodeGenerationAggregate } from "../src/lint/node-generation-ci-policy.ts";
import { resolveAggregateSlots } from "../src/github/ci-aggregate-attempt-resolution.ts";
import { readCiAggregateArtifacts } from "../src/github/ci-aggregate-artifact-reader.ts";

const required = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`missing ${name}`);
  return value;
};
const root = resolve(required("NODE_GENERATION_EVIDENCE_DIR"));
const artifacts = readCiAggregateArtifacts({ root });

const sha = required("GITHUB_SHA");
const runId = required("GITHUB_RUN_ID");
const runAttempt = Number(required("GITHUB_RUN_ATTEMPT"));
const needs = Object.entries(JSON.parse(required("NEEDS_JSON"))).map(([job, value]) => ({ job, result: value.result }));
const resolution = resolveAggregateSlots(artifacts, {
  run_id: runId,
  run_attempt: runAttempt,
  head_sha: sha,
  workflow_revision: sha,
  subject_revision: sha,
  needs,
  windows_lane: required("WINDOWS_CI_LANE"),
});
if (!resolution.ok) throw new Error(`aggregate-attempt-resolution-rejected:${resolution.reason}:${resolution.affected.join(",")}`);
const node = resolution.selected.filter((entry) => entry.aggregate === "node-generation");
const bySlot = Object.fromEntries(node.map((entry) => [entry.slot, entry]));
const result = admitNodeGenerationAggregate({
  evidence: [bySlot.linux?.evidence, bySlot.windows?.evidence],
  expected: { workflow_revision: sha, subject_revision: sha, run_id: runId, run_attempt: runAttempt },
  selectedAttempts: { linux: bySlot.linux.attempt, windows: bySlot.windows.attempt },
});
if (!result.ok) throw new Error(`node-generation-aggregate-rejected:${result.reason}`);
console.log(JSON.stringify({ schema_version: "node-generation-aggregate.v1", ...result }));
