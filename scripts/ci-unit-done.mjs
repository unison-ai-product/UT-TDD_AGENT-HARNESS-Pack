// #2524 (L6 ci-unit-selection §13): 6 単位の各ジョブ (Windows は shard ごと) の最後の upload の直前に呼ぶ。
// 前の step がすべて成功したときだけ走り (if を持たない)、完了印 `$RUNNER_TEMP/unit-done.json` を書く。
// 中身は { head_sha, run_id, run_attempt, unit, job_index, lane, report_digest } で、report_digest は
// 同じジョブが upload した報告 (UNIT_DONE_REPORT) のバイト列の sha256 (報告が無ければ null) である。
// lane は classify job と同じ入力 (event、GITHUB_SHA、base / before) から同じ関数で求める。
import "../src/runtime/windows-hide.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runChangeLaneClassification, SystemGitDiffNamesPort } from "../src/github/change-lane.ts";
import { buildUnitDoneMarker } from "../src/github/ci-unit-attempts.ts";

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
