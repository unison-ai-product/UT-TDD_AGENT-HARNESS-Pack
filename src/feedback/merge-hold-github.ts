import { GH_COMMAND_TIMEOUT_MS, ghCommandEnv } from "../github/gh-command.ts";
import { extractIssueRefs, type HoldFacts, type HoldIssueFact } from "./merge-hold.ts";

type ExecFileSync = (
  command: string,
  args: string[],
  options: { encoding: "utf8"; timeout: number; env: NodeJS.ProcessEnv },
) => string;

function labelNames(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const names: string[] = [];
  for (const entry of value) {
    const name = (entry as { name?: unknown } | null)?.name;
    if (typeof name !== "string") return null;
    names.push(name);
  }
  return names;
}

function runJson(runGh: ExecFileSync, args: string[]): unknown {
  return JSON.parse(
    runGh("gh", args, {
      encoding: "utf8",
      timeout: GH_COMMAND_TIMEOUT_MS,
      env: ghCommandEnv(process.env),
    }),
  );
}

function readIssue(runGh: ExecFileSync, number: number): HoldIssueFact | null {
  try {
    const parsed = runJson(runGh, ["issue", "view", String(number), "--json", "state,labels"]) as {
      state?: unknown;
      labels?: unknown;
    } | null;
    const labels = labelNames(parsed?.labels);
    if (labels === null || (parsed?.state !== "OPEN" && parsed?.state !== "CLOSED")) return null;
    return { number, state: parsed.state, labels };
  } catch {
    return null;
  }
}

/** PR のラベルと、PR が Closes / Refs する Issue のラベル・state を読む。失敗は unreadable に入れる。 */
export function readGhHoldFacts(pr: number, runGh: ExecFileSync): HoldFacts {
  let view: { labels?: unknown; body?: unknown; closingIssuesReferences?: unknown } | null;
  try {
    view = runJson(runGh, [
      "pr",
      "view",
      String(pr),
      "--json",
      "labels,body,closingIssuesReferences",
    ]) as typeof view;
  } catch {
    return { prLabels: [], issues: [], unreadable: [], labelsReadable: false };
  }
  const prLabels = labelNames(view?.labels);
  const closing = Array.isArray(view?.closingIssuesReferences)
    ? (view.closingIssuesReferences as ({ number?: unknown } | null)[])
    : null;
  if (
    prLabels === null ||
    closing === null ||
    (view?.body !== undefined && typeof view.body !== "string")
  ) {
    return { prLabels: prLabels ?? [], issues: [], unreadable: [], labelsReadable: false };
  }
  const numbers = new Set<number>(
    extractIssueRefs(typeof view?.body === "string" ? view.body : ""),
  );
  for (const ref of closing) {
    if (typeof ref?.number === "number") numbers.add(ref.number);
  }
  const issues: HoldIssueFact[] = [];
  const unreadable: number[] = [];
  for (const number of [...numbers].sort((a, b) => a - b)) {
    const issue = readIssue(runGh, number);
    if (issue === null) unreadable.push(number);
    else issues.push(issue);
  }
  return { prLabels, issues, unreadable, labelsReadable: true };
}
