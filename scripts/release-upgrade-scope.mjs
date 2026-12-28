// release-upgrade の前段 job: PR の変更が Pack に入らない文書だけなら版上げを省く (#2321)。
// 契約: dev/docs/design/harness/L6-function-design/release-harness-development.md §5.3
// 判定本体は src/shared/change-lane.ts の releaseUpgradeScope。diff を解けなければ run=true (fail-close)。
import "../src/runtime/windows-hide.ts";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { releaseUpgradeScope } from "../src/shared/change-lane.ts";

const eventName = process.env.SCOPE_EVENT_NAME ?? "";
const baseSha = process.env.SCOPE_BASE_SHA ?? "";
const headSha = process.env.SCOPE_HEAD_SHA ?? "";

function changedFiles() {
  if (!/^[0-9a-f]{40}$/.test(baseSha) || !/^[0-9a-f]{40}$/.test(headSha)) return null;
  try {
    const out = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", `${baseSha}...${headSha}`], {
      encoding: "utf8",
    });
    return out.split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

const scope = releaseUpgradeScope({
  eventName,
  changedFiles: eventName === "pull_request" ? changedFiles() : [],
});
const line = `release-upgrade-scope: run=${scope.run} (${scope.reason})`;
console.log(line);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `run=${scope.run}\n`);
if (process.env.GITHUB_STEP_SUMMARY) {
  const note = scope.run ? "" : " — 版上げは省いた (成功ではなく未実行)";
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## release-upgrade-scope\n- ${line}${note}\n`);
}
