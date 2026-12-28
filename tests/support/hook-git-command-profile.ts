export type HookGitCommandAccess = "read" | "write";

const catalogFiles = new Set([
  "dev/docs/governance/vmodel-document-catalog.md",
  "dev/docs/governance/vmodel-document-disposition-catalog.md",
  "dev/docs/governance/vmodel-document-scale-profiles.md",
  "dev/docs/governance/vmodel-item-target-ledger.md",
  "dev/docs/governance/vmodel-semantic-item-catalog.md",
  "dev/docs/governance/vmodel-source-manifest.md",
  "dev/docs/governance/vmodel-source-target-edges.md",
]);
const objectId = /^[0-9a-f]{40}$/;

function readOnlyCommand(args: readonly string[]): boolean {
  if (args.length === 2 && args[0] === "status" && args[1] === "--porcelain") return true;
  if (args.length === 3 && args[0] === "rev-parse" && args[1] === "--short" && args[2] === "HEAD")
    return true;
  if (
    args.length === 2 &&
    args[0] === "rev-parse" &&
    ["HEAD", "--show-object-format", "--show-toplevel"].includes(args[1])
  )
    return true;
  if (
    args.length === 3 &&
    args[0] === "rev-parse" &&
    args[1] === "--path-format=absolute" &&
    args[2] === "--git-common-dir"
  )
    return true;
  if (args.length === 3 && args[0] === "remote" && args[1] === "get-url" && args[2] === "origin")
    return true;
  if (args.length === 3 && args[0] === "log" && args[1] === "-5" && args[2] === "--format=%h %s")
    return true;
  if (args.length === 2 && args[0] === "ls-files" && args[1] === "-z") return true;
  if (
    args.length === 4 &&
    args[0] === "ls-files" &&
    args[1] === "-s" &&
    args[2] === "--" &&
    catalogFiles.has(args[3])
  )
    return true;
  if (
    args.length === 4 &&
    args[0] === "ls-tree" &&
    objectId.test(args[1]) &&
    args[2] === "--" &&
    args[3] === "ut-tdd.project.json"
  )
    return true;
  if (
    args.length === 2 &&
    args[0] === "show" &&
    /^[0-9a-f]{40}:ut-tdd\.project\.json$/.test(args[1])
  )
    return true;
  return false;
}

/** Only argv forms observed in the reconciled records count as reads. */
export function classifyHookGitCommand(argv: readonly string[]): HookGitCommandAccess {
  let args = [...argv];
  if (args[0] === "-C") {
    if (!args[1]) return "write";
    args = args.slice(2);
  }
  return readOnlyCommand(args) ? "read" : "write";
}

export interface HookGitSourceCount {
  source: string;
  count: number;
}

/** Keep aggregation deterministic and fail when the shim omits runtime attribution. */
export function summarizeHookGitSources(
  calls: readonly { args: readonly string[]; site: { path: string; line: number } | null }[],
): HookGitSourceCount[] {
  const counts = new Map<string, number>();
  for (const call of calls) {
    if (!call.site) throw new Error("Git shim call is missing source attribution");
    const source = `${call.site.path}:${call.site.line}`;
    counts.set(source, (counts.get(source) ?? 0) + 1);
  }
  return [...counts]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([source, count]) => ({ source, count }));
}
