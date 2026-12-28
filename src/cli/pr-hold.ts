import type { Command } from "commander";
import {
  holdPullRequest,
  publishAllHoldStatuses,
  publishHoldStatus,
  releasePullRequest,
  resolveAllOpenTargets,
  resolveHoldTargets,
} from "../feedback/merge-hold-status.ts";
import { createGhHoldPorts } from "../feedback/merge-hold-status-github.ts";

/** `ut-tdd pr hold-status | hold-targets | hold | release` (#2793、L6 merge-readiness-required-check §7)。 */
export function registerPrHoldCommands(pr: Command): void {
  pr.command("hold-status")
    .description("write the merge-hold commit status of a PR head")
    .option("--pr <number>", "PR number")
    .option("--all-open", "write the status of every open PR head (failures are isolated per head)")
    .option("--sha <sha>", "write only to this head SHA (skip when the PR head has moved)")
    .option("--json", "JSON output")
    .action(async (options: { pr?: string; allOpen?: boolean; sha?: string; json?: boolean }) => {
      if (options.allOpen === true) {
        const ports = createGhHoldPorts();
        // 一覧の取得が失敗したら投げる (何も投稿せず非 0)。PR 単位の失敗は列挙して続ける。
        const resolved = await resolveAllOpenTargets({
          listOpenPullRequests: ports.listOpenPullRequests,
          viewPullRequest: ports.viewPullRequest,
        });
        const all = await publishAllHoldStatuses({ targets: resolved.targets, ports });
        for (const f of resolved.failed) {
          process.stderr.write(`pr hold-status FAILED (resolve) — pr=#${f.pr} error=${f.error}\n`);
        }
        if (resolved.failed.length > 0) process.exitCode = 1;
        for (const r of all.results) {
          process.stdout.write(
            `pr hold-status — pr=#${r.pr} head=${r.head} state=${r.state} reason=${r.reason} written=${r.written}\n`,
          );
        }
        for (const f of all.failed) {
          process.stderr.write(
            `pr hold-status FAILED — pr=#${f.pr} sha=${f.sha} error=${f.error}\n`,
          );
        }
        if (all.failed.length > 0) process.exitCode = 1;
        return;
      }
      if (options.pr === undefined) throw new Error("--pr or --all-open is required");
      const result = await publishHoldStatus({
        pr: Number(options.pr),
        ...(options.sha === undefined ? {} : { sha: options.sha }),
        ports: createGhHoldPorts(),
      });
      process.stdout.write(
        options.json
          ? `${JSON.stringify(result)}\n`
          : `pr hold-status — pr=#${result.pr} head=${result.head} state=${result.state} reason=${result.reason} written=${result.written}\n`,
      );
    });
  pr.command("hold-targets")
    .description(
      "print the PRs to write merge-hold for, as a JSON array of {pr, sha} (--pr N, or --issue N for open PRs that reference it)",
    )
    .option("--pr <number>", "PR number")
    .option("--issue <number>", "issue number")
    .option("--all-open", "all open PRs (one per distinct head SHA)")
    .action(async (options: { pr?: string; issue?: string; allOpen?: boolean }) => {
      const ports = createGhHoldPorts();
      if (options.allOpen === true) {
        const all = await resolveAllOpenTargets({
          listOpenPullRequests: ports.listOpenPullRequests,
          viewPullRequest: ports.viewPullRequest,
        });
        process.stdout.write(`${JSON.stringify(all.targets)}\n`);
        for (const f of all.failed) {
          process.stderr.write(`pr hold-targets FAILED — pr=#${f.pr} error=${f.error}\n`);
        }
        if (all.failed.length > 0) process.exitCode = 1;
        return;
      }
      const numbers =
        options.pr !== undefined
          ? [Number(options.pr)]
          : await resolveHoldTargets({
              issue: Number(options.issue),
              listOpenPullRequests: ports.listOpenPullRequests,
            });
      const targets = [];
      for (const number of numbers) {
        targets.push({ pr: number, sha: (await ports.viewPullRequest(number)).headRefOid });
      }
      process.stdout.write(`${JSON.stringify(targets)}\n`);
    });
  pr.command("hold")
    .description("put a PR on hold (label, disable auto-merge, comment, receipt)")
    .requiredOption("--pr <number>", "PR number")
    .requiredOption("--reason <text>", "reason")
    .action(async (options: { pr: string; reason: string }) => {
      const result = await holdPullRequest({
        repoRoot: process.cwd(),
        pr: Number(options.pr),
        reason: options.reason,
        ports: createGhHoldPorts(),
      });
      process.stdout.write(`pr hold — pr=#${result.pr} receipt=${result.receiptPath}\n`);
    });
  pr.command("release")
    .description("remove the hold label from a PR")
    .requiredOption("--pr <number>", "PR number")
    .action(async (options: { pr: string }) => {
      const result = await releasePullRequest({
        repoRoot: process.cwd(),
        pr: Number(options.pr),
        ports: createGhHoldPorts(),
      });
      process.stdout.write(`pr release — pr=#${result.pr} receipt=${result.receiptPath}\n`);
    });
}
