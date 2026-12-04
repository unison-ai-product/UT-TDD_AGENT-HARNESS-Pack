import { readFileSync } from "node:fs";
import type { Command } from "commander";
import { runAutofix } from "../lint/autofix-io.ts";

/** 落とす前の自動修正 (`ut-tdd autofix`、UTV4-FR-084)。Registered from src/cli/lint-gates.ts. */
export function registerAutofixCommands(program: Command): void {
  program
    .command("autofix")
    .description(
      "fix machine-fixable formatting before checks fail (FR-084); never stages or commits",
    )
    .option("--check", "read-only: report what would be fixed, write nothing")
    .option(
      "--base <sha>",
      "start of the range to check (default: origin/main, or the pre-push stdin)",
    )
    .option("--pre-push", "read the pre-push stdin lines to decide the range")
    .option("--json", "print the autofix-result.v1 JSON on stdout")
    .action((options: { check?: boolean; base?: string; prePush?: boolean; json?: boolean }) => {
      const stdin = options.prePush ? readStdin() : undefined;
      const result = runAutofix({
        cwd: process.cwd(),
        check: options.check === true,
        ...(options.base === undefined ? {} : { base: options.base }),
        ...(stdin === undefined ? {} : { stdin }),
        json: options.json === true,
      });
      process.stdout.write(result.stdout);
      process.stderr.write(result.stderr);
      process.exitCode = result.exitCode;
    });
}

function readStdin(): string {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}
