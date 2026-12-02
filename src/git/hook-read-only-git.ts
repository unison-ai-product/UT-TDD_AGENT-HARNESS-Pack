import { type ExecFileSyncOptions, execFileSync } from "node:child_process";

type GitExecOptions = ExecFileSyncOptions;
type GitOutput<Options> = Options extends { encoding: BufferEncoding } ? string : Buffer;

/**
 * Run a hook's Git read using the shared, optional-lock-free child environment.
 * Existing `-C <root>` prefixes are validated in place; cwd-based callers keep
 * their original argument vector and options.
 */
export function runHookReadOnlyGit<const Options extends GitExecOptions | undefined = undefined>(
  args: readonly string[],
  options?: Options,
): GitOutput<Options> {
  const actualOptions = options ?? ({} as NonNullable<Options>);
  if (
    actualOptions.shell === true ||
    (typeof actualOptions.shell === "string" && actualOptions.shell.length > 0)
  ) {
    throw new Error("Hook Git reads cannot use a shell");
  }
  assertReadOnlyGitArgs(args);

  const inheritedEnv = actualOptions.env ?? process.env;
  const env: NodeJS.ProcessEnv = { ...inheritedEnv };
  for (const key of Object.keys(env)) {
    if (
      process.platform === "win32"
        ? key.toUpperCase() === "GIT_OPTIONAL_LOCKS"
        : key === "GIT_OPTIONAL_LOCKS"
    ) {
      delete env[key];
    }
  }
  env.GIT_OPTIONAL_LOCKS = "0";

  return execFileSync("git", [...args], { ...actualOptions, env }) as GitOutput<Options>;
}

function assertReadOnlyGitArgs(args: readonly string[]): void {
  if (args.some((arg) => typeof arg !== "string") || args.length === 0) {
    throw new Error("Hook Git reads require a supported read command");
  }

  let commandIndex = 0;
  if (args[0] === "-C") {
    const path = args[1];
    if (args.length < 3 || !path || path.includes("\0") || path.startsWith("-")) {
      throw new Error("Hook Git reads require one safe `-C <repository>` prefix");
    }
    commandIndex = 2;
  }

  const command = args[commandIndex];
  const rest = args.slice(commandIndex + 1);
  const valid =
    (command === "status" &&
      (same(rest, ["--porcelain"]) ||
        same(rest, ["--porcelain=v1", "-z", "--untracked-files=all"]))) ||
    (command === "diff" && same(rest, ["--cached", "--name-only"])) ||
    (command === "rev-parse" && validRevParse(rest)) ||
    (command === "log" &&
      rest.length === 2 &&
      /^-\d+$/u.test(rest[0] ?? "") &&
      rest[1] === "--format=%h %s") ||
    (command === "show" && rest.length === 1 && /^[0-9a-f^{}]+:[^\0]+$/iu.test(rest[0] ?? "")) ||
    (command === "ls-tree" &&
      rest.length === 3 &&
      /^[0-9a-f^{}]+$/iu.test(rest[0] ?? "") &&
      rest[1] === "--") ||
    (command === "ls-files" &&
      (same(rest, ["-z"]) || (rest.length === 3 && rest[0] === "-s" && rest[1] === "--"))) ||
    (command === "remote" && same(rest, ["get-url", "origin"]));

  if (!valid) throw new Error(`Disallowed hook Git read: ${[command, ...rest].join(" ")}`);
}

function validRevParse(args: readonly string[]): boolean {
  return (
    same(args, ["--short", "HEAD"]) ||
    same(args, ["--show-object-format"]) ||
    same(args, ["HEAD"]) ||
    same(args, ["--show-toplevel"]) ||
    same(args, ["--path-format=absolute", "--git-common-dir"]) ||
    same(args, ["--path-format=absolute", "--git-dir"]) ||
    same(args, ["--is-inside-work-tree"]) ||
    same(args, ["--abbrev-ref", "HEAD"])
  );
}

function same(actual: readonly string[], expected: readonly string[]): boolean {
  return (
    actual.length === expected.length && actual.every((value, index) => value === expected[index])
  );
}
