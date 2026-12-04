// canary.13 (#2072): 集約 job が呼ぶ。--shadow は選択案の記録を step summary と --out に書き、
// --admit は単位の結果を受け入れる (deny は exit 1)。L6 ci-unit-selection §12〜§14。
import "../src/runtime/windows-hide.ts";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { admitRun, shadowRecord } from "../src/github/ci-unit-selection-run.ts";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const jsonFile = (name) => {
  const path = value(name);
  return path ? JSON.parse(readFileSync(path, "utf8")) : undefined;
};

let event = {};
try {
  event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf8"));
} catch {
  event = {};
}
const eventName = process.env.GITHUB_EVENT_NAME ?? "";
const env = {
  eventName,
  headSha: event?.pull_request?.head?.sha ?? process.env.GITHUB_SHA ?? "",
  baseSha: event?.pull_request?.base?.sha,
  beforeSha: event?.before,
  runId: Number(process.env.GITHUB_RUN_ID),
  runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT),
  needsJson: process.env.NEEDS_JSON ?? "{}",
  repoRoot: process.cwd(),
};

function summary(text) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  process.stdout.write(text);
}

if (flag("--shadow")) {
  const { record, markdown } = shadowRecord(env);
  summary(markdown);
  const out = value("--out");
  if (out) writeFileSync(out, `${JSON.stringify(record, null, 2)}\n`);
} else if (flag("--admit")) {
  const { selection, outcome } = admitRun(env, {
    executed: jsonFile("--executed"),
    expected: jsonFile("--expected"),
  });
  if (selection.graph_status === "tree_mismatch") {
    summary("単位の選択: graph_status = tree_mismatch (失敗として記録する)\n");
    process.exit(1);
  }
  if (!outcome.ok) {
    summary(`単位の結果の受け入れを拒否: ${outcome.reason} (${outcome.affected.join(", ")})\n`);
    process.exit(1);
  }
  summary("単位の結果の受け入れ: ok\n");
} else {
  process.stderr.write("usage: ci-unit-selection.mjs --shadow [--out file] | --admit [--executed file] [--expected file]\n");
  process.exit(2);
}
