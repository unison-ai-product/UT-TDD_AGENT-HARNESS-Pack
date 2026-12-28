// #2524 (L6 ci-unit-selection §13): 6 単位の各 job (Windows は shard ごと) の unit-done upload の直前に呼ぶ。
// unit 固有処理の末尾で、前の step がすべて成功したときだけ走る (if を持たない)。後続に aggregate marker が続く場合がある。
// 完了印 `$RUNNER_TEMP/unit-done.json` を書く。
// 中身は { head_sha, run_id, run_attempt, unit, job_index, lane, report_digest } で、report_digest は
// 同じジョブが upload した報告 (UNIT_DONE_REPORT) のバイト列の sha256 (報告が無ければ null) である。
// lane は classify job と同じ入力 (event、GITHUB_SHA、base / before) から同じ関数で求める。
import "../src/runtime/windows-hide.ts";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runChangeLaneClassification, SystemGitDiffNamesPort } from "../src/github/change-lane.ts";
import { buildUnitDoneMarker } from "../src/github/ci-unit-attempts.ts";

// #2531 aggregate marker mode shares the already approved CI marker entrypoint.
// It stays isolated from the #2524 unit-done schema and writes one scoped marker.
if (process.env.CI_AGGREGATE) {
  const required = (key) => {
    const value = process.env[key];
    if (!value) throw new Error(`missing ${key}`);
    return value;
  };
  const aggregate = required("CI_AGGREGATE");
  const slot = required("CI_AGGREGATE_SLOT");
  const evidenceFile = required("CI_AGGREGATE_EVIDENCE_FILE");
  const markerFile = required("CI_AGGREGATE_SUCCESS_FILE");
  const runId = required("GITHUB_RUN_ID");
  const runAttempt = Number(required("GITHUB_RUN_ATTEMPT"));
  const headSha = required("GITHUB_SHA");
  if (!Number.isSafeInteger(runAttempt) || runAttempt < 1 || !/^[a-f0-9]{40}$/.test(headSha))
    throw new Error("invalid current run binding");
  const evidenceBytes = readFileSync(evidenceFile);
  const evidence = JSON.parse(evidenceBytes.toString("utf8"));
  const evidenceHead = aggregate === "node-generation" ? evidence.workflow_revision : evidence.head_sha;
  if (evidence.run_id !== runId || evidence.run_attempt !== runAttempt || evidenceHead !== headSha)
    throw new Error("evidence does not bind current run");
  const prefix = `${aggregate === "node-generation" ? "node-generation" : aggregate === "windows-lane" ? "harness-lane" : "windows-shard"}-${slot}-run-${runId}-attempt-${runAttempt}`;
  const marker = {
    schema_version: "ci-aggregate-success.v1",
    aggregate,
    slot,
    run_id: runId,
    run_attempt: runAttempt,
    head_sha: headSha,
    evidence_name: `${prefix}.evidence.json`,
    evidence_sha256: createHash("sha256").update(evidenceBytes).digest("hex"),
    ...(aggregate === "node-generation"
      ? { workflow_revision: evidence.workflow_revision, subject_revision: evidence.subject_revision }
      : aggregate === "windows-lane"
        ? { lane: evidence.lane }
        : { shard: evidence.shard }),
  };
  writeFileSync(markerFile, `${JSON.stringify(marker)}\n`, { flag: "wx" });
  process.stdout.write(`aggregate success marker: ${JSON.stringify(marker)}\n`);
  process.exit(0);
}

let event = {};
try {
  event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf8"));
} catch {
  event = {};
}
const { lane } = runChangeLaneClassification({
  eventName: process.env.GITHUB_EVENT_NAME ?? "",
  headSha: process.env.GITHUB_SHA ?? "",
  baseSha: event?.pull_request?.base?.sha,
  beforeSha: event?.before,
  git: new SystemGitDiffNamesPort(process.cwd()),
});
const reportPath = process.env.UNIT_DONE_REPORT;
const jobIndex = process.env.UNIT_DONE_JOB_INDEX;
const marker = buildUnitDoneMarker({
  head_sha: event?.pull_request?.head?.sha ?? process.env.GITHUB_SHA ?? "",
  run_id: Number(process.env.GITHUB_RUN_ID),
  run_attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
  unit: process.env.UNIT_DONE_UNIT ?? "",
  job_index: jobIndex === undefined || jobIndex === "" ? null : Number(jobIndex),
  lane,
  report: reportPath && existsSync(reportPath) ? readFileSync(reportPath) : null,
});
if (!process.env.RUNNER_TEMP) throw new Error("unit done marker: RUNNER_TEMP is required");
writeFileSync(join(process.env.RUNNER_TEMP, "unit-done.json"), `${JSON.stringify(marker)}\n`);
process.stdout.write(`unit done marker: ${JSON.stringify(marker)}\n`);
