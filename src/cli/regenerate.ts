import type { Command } from "commander";
import {
  applyRegeneratePlan,
  checkRegeneratePlan,
  exitCodeOf,
  planRegenerate,
  type RegenerateInput,
  type RegenerateIo,
  type RegenerateResult,
} from "../derive/regenerate.ts";
import { buildRegenerateInput, makeRegenerateIo } from "../derive/regenerate-io.ts";

const USAGE = "usage: ut-tdd regenerate [--check] [--only <id>] [--json]\n";

interface Parsed {
  check: boolean;
  json: boolean;
  only?: string;
}

function parseArgv(argv: string[]): Parsed | null {
  const parsed: Parsed = { check: false, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--check") parsed.check = true;
    else if (arg === "--json") parsed.json = true;
    else if (arg === "--only") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) return null;
      parsed.only = value;
      index += 1;
    } else return null;
  }
  return parsed;
}

function summary(result: RegenerateResult): string {
  const lines = [
    `regenerate (${result.mode}): ${result.ok ? "OK" : "NG"}`,
    ...result.changed.map(
      (entry) => `  ${result.mode === "write" ? "wrote" : "would write"}: ${entry.output}`,
    ),
    ...result.findings.map(
      (finding) =>
        `  ${finding.rule}: ${finding.subject}${finding.reason ? ` (${finding.reason})` : ""}`,
    ),
  ];
  return `${lines.join("\n")}\n`;
}

/** 純粋な CLI 層。argv の解釈と、標準出力の文字列・終了コードを返す (process は起動しない)。 */
export function runRegenerateCli(
  argv: string[],
  deps: { input: RegenerateInput; io: RegenerateIo },
): { exitCode: 0 | 1 | 2; stdout: string } {
  const parsed = parseArgv(argv);
  if (parsed === null) return { exitCode: 2, stdout: USAGE };
  if (parsed.only !== undefined && !deps.input.registry.some((entry) => entry.id === parsed.only))
    return { exitCode: 2, stdout: `unknown --only id: ${parsed.only}\n${USAGE}` };
  const plan = planRegenerate({
    ...deps.input,
    ...(parsed.only === undefined ? {} : { only: parsed.only }),
  });
  const result = parsed.check ? checkRegeneratePlan(plan) : applyRegeneratePlan(plan, deps.io);
  return {
    exitCode: exitCodeOf(result),
    stdout: parsed.json ? `${JSON.stringify(result, null, 2)}\n` : summary(result),
  };
}

/** 派生する一覧の再生成 (`ut-tdd regenerate`、UTV4-FR-080)。Registered from src/cli/lint-gates.ts. */
export function registerRegenerateCommands(program: Command): void {
  program
    .command("regenerate")
    .description(
      "regenerate derived lists from their sources (FR-080); --check writes nothing and fails on a diff",
    )
    .allowUnknownOption()
    .allowExcessArguments()
    .helpOption(false)
    .action(() => {
      const argv = process.argv.slice(process.argv.indexOf("regenerate") + 1);
      const root = process.cwd();
      const cli = program.commands.map((command) => ({
        name: command.name(),
        derivedWriter: command.name() === "regenerate",
      }));
      const result = runRegenerateCli(argv, {
        input: buildRegenerateInput(root, cli),
        io: makeRegenerateIo(root),
      });
      process.stdout.write(result.stdout);
      process.exitCode = result.exitCode;
    });
}
