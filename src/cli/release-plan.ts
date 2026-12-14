import type { Command } from "commander";
import { buildReleasePublicationPlan } from "../github/ops-guard.ts";
import { checkPackMergeGate } from "../github/pack-merge-gate.ts";

/** `distribution release-plan` と、Release 作成前の `distribution pack-merge-gate` (#2428)。 */
export function registerReleasePlanCommands(distribution: Command, defaultRepo: string): void {
  distribution
    .command("release-plan")
    .description(
      "emit non-destructive git tag and gh release commands for human-approved publishing",
    )
    .requiredOption("--tag <tag>", "release tag, e.g. v0.1.0")
    .option("--repo <name>", "GitHub repository for release publication", defaultRepo)
    .option("--pack-pr <number>", "Pack PR number for the pre-release merge gate")
    .option("--json", "JSON output")
    .action((opts: { tag: string; repo?: string; packPr?: string; json?: boolean }) => {
      const plan = buildReleasePublicationPlan({
        tag: opts.tag,
        repo: opts.repo ?? defaultRepo,
        packPr: opts.packPr,
        dryRun: true,
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
        process.exitCode = plan.ok ? 0 : 1;
        return;
      }
      process.stdout.write(
        `release plan: ${plan.ok ? "ok" : "blocked"} tag=${plan.tag} repo=${plan.repo}\n`,
      );
      for (const command of plan.commands) process.stdout.write(`  ${command}\n`);
      process.stdout.write("  publish: requires PO approval; commands were not executed\n");
      process.exitCode = plan.ok ? 0 : 1;
    });

  distribution
    .command("pack-merge-gate")
    .description("verify the Pack PR is merged and the tag resolves to its merge commit")
    .requiredOption("--pr <number>", "Pack PR number")
    .requiredOption("--tag <tag>", "release tag to publish")
    .option("--repo <name>", "Pack repository", defaultRepo)
    .option("--json", "JSON output")
    .action((opts: { pr: string; tag: string; repo?: string; json?: boolean }) => {
      const decision = checkPackMergeGate({
        repo: opts.repo ?? defaultRepo,
        pr: /^\d+$/.test(opts.pr) ? Number(opts.pr) : 0,
        tag: opts.tag,
      });
      if (opts.json) process.stdout.write(`${JSON.stringify(decision, null, 2)}\n`);
      else {
        const e = decision.evidence;
        process.stdout.write(
          `pack-merge-gate: ${decision.ok ? "ok" : `blocked ${decision.reason}`} pr=${e.pr} merge=${e.mergeSha} head=${e.headSha} tag=${e.tag}->${e.tagTargetSha}\n`,
        );
      }
      process.exitCode = decision.ok ? 0 : 1;
    });
}
