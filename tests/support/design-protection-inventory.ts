import { gitTextRaw as git } from "./git.ts";

export function inventory(root: string, prefixes: readonly string[]): Map<string, string[]> {
  const tracked = git(root, "ls-files", "-z").split("\0").filter(Boolean);
  return new Map(
    prefixes.map((prefix) => [prefix, tracked.filter((path) => path.startsWith(prefix))]),
  );
}
