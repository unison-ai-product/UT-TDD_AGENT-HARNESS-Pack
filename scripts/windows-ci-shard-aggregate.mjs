import "../src/runtime/windows-hide.ts";
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { classifyChangeLane, resolveChangeDiffRange, SystemGitDiffNamesPort } from "../src/github/change-lane.ts";
import { resolveAggregateSlots } from "../src/github/ci-aggregate-attempt-resolution.ts";
import { readCiAggregateArtifacts } from "../src/github/ci-aggregate-artifact-reader.ts";
import { admitWindowsShardAggregate } from "../src/lint/windows-ci-shard-admission.ts";
import { readWindowsCiBinding, WindowsCiEvidenceError } from "./windows-ci-shard-evidence.mjs";

function changedPaths(expected, env) {
  try {
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
    const { range } = resolveChangeDiffRange({
      eventName: env.GITHUB_EVENT_NAME ?? "", headSha: expected.head_sha,
      baseSha: event?.pull_request?.base?.sha, beforeSha: event?.before,
    });
    return range ? new SystemGitDiffNamesPort(process.cwd()).diffNames(range) : null;
  } catch { return null; }
}

function run(args, env) {
  try {
    if (args.length !== 2 || args[0] !== "--evidence-dir" || !isAbsolute(args[1])) throw new WindowsCiEvidenceError("malformed_evidence");
    const expected = readWindowsCiBinding(env);
    const paths = changedPaths(expected, env);
    const lane = classifyChangeLane(paths ?? []).lane;
    const needs = Object.entries(JSON.parse(env.NEEDS_JSON ?? "{}")).map(([job, value]) => ({ job, result: value.result }));
    const resolution = resolveAggregateSlots(readCiAggregateArtifacts({ root: resolve(args[1]) }), {
      ...expected,
      workflow_revision: env.GITHUB_SHA,
      subject_revision: env.GITHUB_SHA,
      needs,
      windows_lane: lane,
    });
    if (!resolution.ok) return { ok: false, reason: resolution.reason, affected: resolution.affected };
    const lanes = resolution.selected.filter((entry) => entry.aggregate === "windows-lane");
    const shards = resolution.selected.filter((entry) => entry.aggregate === "windows-shard");
    const selectedAttempts = {
      lane: Object.fromEntries(lanes.map(({ slot, attempt }) => [slot, attempt])),
      shard: Object.fromEntries(shards.map(({ slot, attempt }) => [slot, attempt])),
    };
    return admitWindowsShardAggregate({
      expected, changedPaths: paths,
      selectedAttempts,
      laneEvidence: lanes.map(({ evidence }) => evidence),
      shardEvidence: shards.map(({ evidence }) => evidence),
    });
  } catch (error) {
    return error instanceof WindowsCiEvidenceError
      ? { ok: false, reason: error.reason, affected: error.affected }
      : { ok: false, reason: "malformed_evidence", affected: [] };
  }
}

if (import.meta.main) {
  const result = run(process.argv.slice(2), process.env);
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}
