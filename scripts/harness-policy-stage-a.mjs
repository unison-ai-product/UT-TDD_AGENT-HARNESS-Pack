import "../src/runtime/windows-hide.ts";
import { runGh } from "../src/github/gh-command.ts";
import { SystemGitCommandPort } from "../src/github/git-diff.ts";
import { runPolicyStageACommand } from "../src/github/policy-guard-cli.ts";
import { createGhPolicyStatusPort } from "../src/github/policy-status-port.ts";

// harness-check-pr-discipline の step 入口 (issue #2556 段 A)。
// 認証は job に自動で渡る GITHUB_TOKEN だけ (GH_TOKEN 経由、secret は読まない)。
const repository = process.env.GITHUB_REPOSITORY;
const status = repository ? createGhPolicyStatusPort(repository, runGh) : null;

process.exitCode = await runPolicyStageACommand(process.argv.slice(2), {
  git: new SystemGitCommandPort(process.cwd()),
  write: (line) => process.stdout.write(`${line}\n`),
  status,
});
