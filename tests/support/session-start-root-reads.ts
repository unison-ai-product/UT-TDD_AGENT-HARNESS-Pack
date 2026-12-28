/** SessionStart が起動した command の記録から、project root の解決ごとの Git 読取を数える。 */
export interface Command {
  file: "git" | "gh";
  args: string[];
}

export const TOPOLOGY = [
  "rev-parse --show-toplevel",
  "rev-parse --path-format=absolute --git-common-dir",
];
export const IDENTITY_READ = [
  "rev-parse --show-object-format",
  "rev-parse HEAD",
  "ls-tree",
  "show",
  "rev-parse HEAD",
  "remote get-url origin",
];

export function summarizeRootReads(commands: Command[]): string[][] {
  const resolutions: string[][] = [];
  for (const { file, args } of commands) {
    if (file !== "git" || args[0] !== "-C") continue;
    const git = args.slice(2);
    const command = git.join(" ");
    if (command === TOPOLOGY[0]) resolutions.push([]);
    const current = resolutions.at(-1);
    if (!current) continue;
    const signature = git[0] === "ls-tree" || git[0] === "show" ? git[0] : command;
    if (TOPOLOGY.includes(signature) || IDENTITY_READ.includes(signature)) {
      current.push(signature);
    }
  }
  return resolutions;
}
