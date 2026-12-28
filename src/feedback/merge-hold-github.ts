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
    return parseIssueFact(runJson(runGh, ISSUE_VIEW_ARGS(number)) as never, number);
  } catch {
    return null;
  }
}

type HoldViewJson = {
  labels?: unknown;
  body?: unknown;
  closingIssuesReferences?: unknown;
} | null;

const UNREADABLE_FACTS: HoldFacts = {
  prLabels: [],
  issues: [],
  unreadable: [],
  labelsReadable: false,
};

function parseIssueFact(parsed: { state?: unknown; labels?: unknown } | null, number: number) {
  const labels = labelNames(parsed?.labels);
  // 参照番号が PR のとき gh は MERGED を返す。終端状態で OPEN でないので CLOSED と同じに扱う (hold にならない)。
  const state =
    parsed?.state === "OPEN"
      ? "OPEN"
      : parsed?.state === "CLOSED" || parsed?.state === "MERGED"
        ? "CLOSED"
        : null;
  if (labels === null || state === null) return null;
  return { number, state, labels } satisfies HoldIssueFact;
}

/** PR view の JSON から、読むべき Issue 番号を取り出す。形が不正なら読めない事実 (labelsReadable=false)。 */
function planIssueReads(view: HoldViewJson): { prLabels: string[]; numbers: number[] } | HoldFacts {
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
  return { prLabels, numbers: [...numbers].sort((a, b) => a - b) };
}

const PR_VIEW_ARGS = (pr: number) => [
  "pr",
  "view",
  String(pr),
  "--json",
  "labels,body,closingIssuesReferences",
];
const ISSUE_VIEW_ARGS = (number: number) => [
  "issue",
  "view",
  String(number),
  "--json",
  "state,labels",
];

/** PR のラベルと、PR が Closes / Refs する Issue のラベル・state を読む。失敗は unreadable に入れる。 */
export function readGhHoldFacts(pr: number, runGh: ExecFileSync): HoldFacts {
  let view: HoldViewJson;
  try {
    view = runJson(runGh, PR_VIEW_ARGS(pr)) as HoldViewJson;
  } catch {
    return UNREADABLE_FACTS;
  }
  const plan = planIssueReads(view);
  if ("labelsReadable" in plan) return plan;
  const issues: HoldIssueFact[] = [];
  const unreadable: number[] = [];
  for (const number of plan.numbers) {
    const issue = readIssue(runGh, number);
    if (issue === null) unreadable.push(number);
    else issues.push(issue);
  }
  return { prLabels: plan.prLabels, issues, unreadable, labelsReadable: true };
}

/** `readGhHoldFacts` の非同期版 (実体の gh 実行は gh-command.ts の runGh)。判定は同じ。 */
export async function readGhHoldFactsAsync(
  pr: number,
  runGhAsync: (args: readonly string[]) => Promise<string>,
): Promise<HoldFacts> {
  let view: HoldViewJson;
  try {
    view = JSON.parse(await runGhAsync(PR_VIEW_ARGS(pr))) as HoldViewJson;
  } catch {
    return UNREADABLE_FACTS;
  }
  const plan = planIssueReads(view);
  if ("labelsReadable" in plan) return plan;
  const issues: HoldIssueFact[] = [];
  const unreadable: number[] = [];
  for (const number of plan.numbers) {
    let issue: HoldIssueFact | null;
    try {
      issue = parseIssueFact(JSON.parse(await runGhAsync(ISSUE_VIEW_ARGS(number))), number);
    } catch {
      issue = null;
    }
    if (issue === null) unreadable.push(number);
    else issues.push(issue);
  }
  return { prLabels: plan.prLabels, issues, unreadable, labelsReadable: true };
}
