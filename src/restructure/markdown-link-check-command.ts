import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { checkMarkdownLinkDiff } from "./markdown-link-check.ts";
import { loadMoveTableInput } from "./move-table-input.ts";

const FLAGS = [
  "--base-commit",
  "--exact-head",
  "--codemod-commit",
  "--move-table",
  "--move-table-sha256",
] as const;

type Flag = (typeof FLAGS)[number];

interface ParsedOptions {
  readonly baseCommit: string;
  readonly exactHead: string;
  readonly codemodCommit: string;
  readonly moveTablePath: string;
  readonly moveTableSha256: string;
}

function parse(args: readonly string[]): ParsedOptions {
  const options: Partial<Record<Flag, string>> = {};
  for (let index = 0; index < args.length; index += 1) {
    const rawFlag = args[index];
    if (!FLAGS.includes(rawFlag as Flag) || Object.hasOwn(options, rawFlag ?? ""))
      throw new Error(`unknown or duplicate argument: ${rawFlag}`);
    const flag = rawFlag as Flag;
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
    options[flag] = value;
    index += 1;
  }
  const missing = FLAGS.filter((flag) => !options[flag]);
  if (missing.length) throw new Error(`required arguments: ${missing.join(", ")}`);
  const required = (flag: Flag): string => options[flag] as string;
  return {
    baseCommit: required("--base-commit"),
    exactHead: required("--exact-head"),
    codemodCommit: required("--codemod-commit"),
    moveTablePath: required("--move-table"),
    moveTableSha256: required("--move-table-sha256"),
  };
}

export function main(args: readonly string[] = process.argv.slice(2)): void {
  try {
    const options = parse(args);
    const repoRoot = process.cwd();
    const table = loadMoveTableInput({
      repo: repoRoot,
      baseCommit: options.baseCommit,
      codemodCommit: options.codemodCommit,
      moveTablePath: options.moveTablePath,
      expectedSha256: options.moveTableSha256,
    });
    const result = checkMarkdownLinkDiff({
      repoRoot,
      baseCommit: table.baseCommit,
      head: options.exactHead,
      moves: table.moves,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(
      `restructure-markdown-links: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 2;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) main();
