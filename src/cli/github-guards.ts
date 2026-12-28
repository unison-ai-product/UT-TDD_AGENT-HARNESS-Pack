import type { Command } from "commander";
import { createGhBackflowPorts, runBackflowCheck } from "../github/backflow-check.ts";
import { runDesignProtectionCommandWithFreezeGate } from "../github/design-protection.ts";
import { SystemGitCommandPort } from "../github/git-diff.ts";

/** `ut-tdd github` 配下のガード系コマンド (design-protection、backflow-check)。 */
export function registerGithubGuardCommands(github: Command): void {
  github
    .command("design-protection")
    .description("実装 PR による設計書・テスト設計の書き換えをfail-closeで拒否")
    .requiredOption("--base <ref>", "比較元commit/ref")
    .requiredOption("--head <ref>", "比較先commit/ref")
    .option("--json", "JSON output")
    .action((options: { base: string; head: string; json?: boolean }) => {
      const argv = ["--base", options.base, "--head", options.head];
      if (options.json) argv.push("--json");
      process.exitCode = runDesignProtectionCommandWithFreezeGate(argv, {
        git: new SystemGitCommandPort(process.cwd()),
        write: (line) => process.stdout.write(`${line}\n`),
      });
    });

  github
    .command("backflow-check")
    .description(
      "backflow の重複 path を正の Issue へ 1 件のコメント (event) として集める (UTV4-AC-060 a)",
    )
    .action(async () => {
      const outcome = await runBackflowCheck(createGhBackflowPorts());
      for (const finding of outcome.findings) process.stdout.write(`${finding}\n`);
      process.exitCode = outcome.exitCode;
    });
}
