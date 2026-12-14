import type { Command } from "commander";
import { loadConsumerOverrides } from "../setup/consumer-overrides.ts";

/** `ut-tdd overrides check` (#2484): 導入先の差し替えを読み、弱める差し替えがあれば exit 1。 */
export function registerOverridesCommands(program: Command): void {
  const overrides = program.command("overrides").description("consumer override slot (#2484)");
  overrides
    .command("check")
    .description("validate .ut-tdd/overrides/ (strengthening-only)")
    .option("--root <dir>", "consumer root, defaults to the current directory")
    .option("--json", "JSON output")
    .action((options: { root?: string; json?: boolean }) => {
      const result = loadConsumerOverrides(options.root ?? process.cwd());
      if (options.json) process.stdout.write(`${JSON.stringify(result)}\n`);
      else if (result.ok) process.stdout.write("overrides - OK\n");
      else {
        for (const r of result.rejections) {
          process.stderr.write(`overrides - ${r.reason}: ${r.file}${r.key ? ` ${r.key}` : ""}\n`);
        }
      }
      process.exitCode = result.ok ? 0 : 1;
    });
}
