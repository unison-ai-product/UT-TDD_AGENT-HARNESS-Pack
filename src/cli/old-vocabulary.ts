import type { Command } from "commander";
import { analyzeAc082Commit } from "../lint/ac082-transition.ts";

export function registerOldVocabularyCommands(program: Command): void {
  program
    .command("old-vocabulary")
    .description("Check old layer vocabulary in a committed Git tree")
    .command("check")
    .requiredOption("--commit <sha>", "full Git commit SHA to inspect")
    .action(({ commit }: { commit: string }) => {
      const report = analyzeAc082Commit(process.cwd(), commit);
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      if (report.findings.length > 0) process.exitCode = 1;
    });
}
