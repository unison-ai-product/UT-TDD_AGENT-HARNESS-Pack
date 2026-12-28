/**
 * FR-082 `roadmap next` の GitHub の取得 (issue #2125、L6 `roadmap-next.md` §8.2 の 1〜6)。
 * GraphQL のページング、番号指定の追加取得、祖先の補完、`deriveStageMembers` への接続、入口の評価を行い、
 * 選定の入力 (snapshot に保存する形) を組み立てる。途中で失敗すれば throw し、部分の結果を返さない。
 */
import { execFileSync } from "node:child_process";
import { ghCommandEnv } from "../github/gh-command.ts";
import { type DraftEvidencePorts, isAc046Target, readinessOfBody } from "./draft-readiness.ts";
import {
  type EntryDeps,
  type EntryStatus,
  evaluateStageEntry,
  type IssueSnapshot,
  type PrSnapshot,
  type RoadmapNextInput,
  referencedIssues,
  type StageMembers,
  type StartStatus,
} from "./next.ts";
import { deriveStageMembers, type SubIssueSource } from "./remote.ts";
import type { Roadmap } from "./schema.ts";

type Json = Record<string, unknown>;

function record(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};
}
function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 予定外の検査の対象外にする既定のラベル (L6 §6)。 */
export const DEFAULT_EXEMPT_LABELS = ["dependencies", "github_actions"];

/** snapshot に保存する入力 (`RoadmapNextInput` から `lane` と `nowMs` を除いたもの)。 */
export type SnapshotInput = Omit<RoadmapNextInput, "lane" | "nowMs">;

export interface FetchedInput {
  input: SnapshotInput;
  stalls: string[] | null;
}
// ---- GitHub の取得 (L6 §8.2) ----

/** GraphQL の 1 回の呼び出し。応答 (`{ data, errors }`) を返す。失敗・timeout は throw する。 */
export type GraphqlRunner = (
  query: string,
  variables: Record<string, string>,
  timeoutMs: number,
) => unknown;

const MAX_PAGES = 10;
const BATCH = 50;
const MAX_ANCESTOR_ROUNDS = 10;
const ISSUE_FIELDS =
  "number state createdAt body labels(first:50){pageInfo{hasNextPage} nodes{name}} parent{number} subIssuesSummary{total} blockedBy(first:50){pageInfo{hasNextPage} nodes{number state}} assignees(first:1){nodes{login}}";
const ISSUES_QUERY = `query($owner:String!,$name:String!,$cursor:String){repository(owner:$owner,name:$name){issues(states:OPEN,first:100,after:$cursor){pageInfo{hasNextPage endCursor} nodes{${ISSUE_FIELDS}}}}}`;
const PRS_QUERY = `query($owner:String!,$name:String!,$cursor:String){repository(owner:$owner,name:$name){pullRequests(states:OPEN,first:50,after:$cursor){pageInfo{hasNextPage endCursor} nodes{number isDraft body labels(first:50){pageInfo{hasNextPage} nodes{name}} closingIssuesReferences(first:50){pageInfo{hasNextPage} nodes{number}}}}}}`;

function byNumbersQuery(numbers: number[]): string {
  const fields = numbers.map((n) => `i${n}: issue(number:${n}){${ISSUE_FIELDS}}`).join(" ");
  return `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${fields}}}`;
}

interface Budget {
  clock: () => number;
  deadline: number;
}

function remaining(budget: Budget): number {
  const left = budget.deadline - budget.clock();
  if (left <= 0) throw new Error("roadmap next: fetch timeout");
  return left;
}

function repositoryOf(response: unknown): Json {
  const repository = record(record(response).data).repository;
  if (!isRecord(repository)) throw new Error("roadmap next: repository is missing");
  return repository;
}

function connection(value: unknown, label: string): Json {
  const c = record(value);
  if (!Array.isArray(c.nodes) || !isRecord(c.pageInfo)) {
    throw new Error(`roadmap next: ${label} response is missing`);
  }
  return c;
}

function names(value: unknown, label: string): string[] {
  const c = connection(value, label);
  if (record(c.pageInfo).hasNextPage === true)
    throw new Error(`roadmap next: ${label} is incomplete`);
  return list(c.nodes).map((n) => String(record(n).name));
}

function toIssue(node: Json): IssueSnapshot {
  const blocked = connection(node.blockedBy, "blockedBy");
  const number = node.number;
  if (!Number.isInteger(number)) throw new Error("roadmap next: issue number is missing");
  return {
    number: number as number,
    state: node.state === "CLOSED" ? "CLOSED" : "OPEN",
    createdAt: typeof node.createdAt === "string" ? node.createdAt : "",
    labels: names(node.labels, "labels"),
    parent: Number.isInteger(record(node.parent).number)
      ? (record(node.parent).number as number)
      : null,
    subIssueTotal: Number(record(node.subIssuesSummary).total ?? 0),
    blockedBy: list(blocked.nodes).map((b) => ({
      number: Number(record(b).number),
      state: record(b).state === "CLOSED" ? "CLOSED" : "OPEN",
    })),
    blockedByComplete: record(blocked.pageInfo).hasNextPage !== true,
  };
}

function toPr(node: Json): PrSnapshot {
  const closing = connection(node.closingIssuesReferences, "closingIssuesReferences");
  if (record(closing.pageInfo).hasNextPage === true) {
    throw new Error("roadmap next: closingIssuesReferences is incomplete");
  }
  return {
    number: Number(node.number),
    isDraft: node.isDraft === true,
    labels: names(node.labels, "labels"),
    body: typeof node.body === "string" ? node.body : "",
    closingIssues: list(closing.nodes).map((n) => Number(record(n).number)),
  };
}

/** ページングする 1 種類の一覧 (query と、応答の repository の下の field)。 */
interface PageSpec {
  query: string;
  field: "issues" | "pullRequests";
}

function collect(graphql: GraphqlRunner, budget: Budget, spec: PageSpec): Json[] {
  const { query, field } = spec;
  const nodes: Json[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const variables: Record<string, string> = cursor === undefined ? {} : { cursor };
    const c = connection(repositoryOf(graphql(query, variables, remaining(budget)))[field], field);
    nodes.push(...list(c.nodes).map(record));
    const pageInfo = record(c.pageInfo);
    if (pageInfo.hasNextPage !== true) return nodes;
    cursor = typeof pageInfo.endCursor === "string" ? pageInfo.endCursor : "";
    if (cursor === "") throw new Error("roadmap next: pagination cursor is missing");
  }
  throw new Error(`roadmap next: ${field} exceeds ${MAX_PAGES} pages`);
}

/** 番号で Issue を取る。存在しない番号 (PR を含む) は応答で null になり、結果に載せない。 */
function fetchByNumbers(
  graphql: GraphqlRunner,
  budget: Budget,
  numbers: number[],
): { issue: IssueSnapshot; node: Json }[] {
  const found: { issue: IssueSnapshot; node: Json }[] = [];
  for (let i = 0; i < numbers.length; i += BATCH) {
    const chunk = numbers.slice(i, i + BATCH);
    const repository = repositoryOf(graphql(byNumbersQuery(chunk), {}, remaining(budget)));
    for (const n of chunk) {
      const node = repository[`i${n}`];
      if (isRecord(node)) found.push({ issue: toIssue(node), node });
    }
  }
  return found;
}

/** 取得した Issue の集合から、FR-081 の `deriveStageMembers` に渡す sub-issue の source を作る。 */
export function indexedSubIssueSource(issues: IssueSnapshot[]): SubIssueSource {
  const children = new Map<number, number[]>();
  const state = new Map<number, "open" | "closed">();
  for (const issue of issues) {
    state.set(issue.number, issue.state === "CLOSED" ? "closed" : "open");
    if (issue.parent !== null) {
      children.set(issue.parent, [...(children.get(issue.parent) ?? []), issue.number]);
    }
  }
  return {
    children: async (n) => [...(children.get(n) ?? [])].sort((a, b) => a - b),
    state: async (n) => state.get(n) ?? { kind: "unavailable" },
  };
}

/** FR-005 の検査の入力 (L6 §8.3)。`assignees` は取得できた open の Issue だけが key を持つ。 */
export interface StartFacts {
  open: IssueSnapshot[];
  assignees: Record<number, string[]>;
  prs: PrSnapshot[];
}

/** 応答の `assignees.nodes` から login の配列を読む。field が無ければ undefined (取得できていない)。 */
function assigneesOf(node: Json): string[] | undefined {
  const a = node.assignees;
  if (!isRecord(a) || !Array.isArray(a.nodes)) return undefined;
  return a.nodes.map((n) => String(record(n).login));
}

export interface FetchOptions {
  graphql: GraphqlRunner;
  roadmap: Roadmap;
  clock: () => number;
  /** FR-005 の二重着手の検査 (L6 §8.3)。既定は `next-inputs.ts` の `deriveStartStatus`。 */
  startCheck: (facts: StartFacts) => Record<number, StartStatus>;
  runCommand: EntryDeps["runCommand"];
  /** FR-083 の `formatStallLines` の出力。取得できなければ null。引数は取得の予算の残り (ms)。 */
  stalls: (remainingMs: number) => string[] | null;
  derive?: typeof deriveStageMembers;
  /** AC-046 の起草元 evidence の取得。無ければ対象の Issue はすべて unknown (開始不可)。 */
  draftEvidence?: DraftEvidencePorts;
}

/**
 * すべての Issue に `isAc046Target` (boolean) を載せ、AC-046 対象の open Issue には起草元 evidence の
 * 判定も載せる (L6 draft-issue-readiness §3)。snapshot は本文を持たないため、対象の識別を値で残す。
 */
export function withDraftReadiness(
  issue: IssueSnapshot,
  body: string,
  ports: DraftEvidencePorts | undefined,
): IssueSnapshot {
  const target = isAc046Target(issue.labels, body);
  if (issue.state !== "OPEN" || !target) return { ...issue, isAc046Target: target };
  return {
    ...issue,
    isAc046Target: true,
    draftReadiness:
      ports === undefined
        ? { state: "unknown", reason: "evidence-ports-missing" }
        : readinessOfBody(body, ports),
  };
}

/** 滞留は取得の予算の残りの中で取る。残りが無ければ取得できないものとして null。 */
function stallsWithin(options: FetchOptions, budget: Budget): string[] | null {
  const left = budget.deadline - budget.clock();
  return left > 0 ? options.stalls(left) : null;
}

/** L6 §8.2 の取得。途中で 1 つでも失敗すれば throw し、部分の結果を返さない。 */
export async function fetchRoadmapNextInput(
  options: FetchOptions,
  timeoutMs: number,
): Promise<FetchedInput> {
  const budget: Budget = { clock: options.clock, deadline: options.clock() + timeoutMs };
  const { graphql, roadmap } = options;
  const byNumber = new Map<number, IssueSnapshot>();
  const assignees: Record<number, string[]> = {};
  const bodies = new Map<number, string>();
  const note = (issue: IssueSnapshot, node: Json): void => {
    byNumber.set(issue.number, issue);
    bodies.set(issue.number, typeof node.body === "string" ? node.body : "");
    const found = assigneesOf(node);
    if (found !== undefined) assignees[issue.number] = found;
  };
  for (const node of collect(graphql, budget, { query: ISSUES_QUERY, field: "issues" })) {
    note(toIssue(node), node);
  }
  const prs = collect(graphql, budget, { query: PRS_QUERY, field: "pullRequests" }).map(toPr);
  // open の PR が参照する Issue、blockedBy の Issue、工程の parent_issue (state を問わない)。
  const wanted = new Set<number>();
  for (const pr of prs) for (const n of referencedIssues(pr)) wanted.add(n);
  for (const issue of byNumber.values()) for (const b of issue.blockedBy) wanted.add(b.number);
  for (const stage of roadmap.stages) wanted.add(stage.parent_issue);
  const missing = new Set<number>();
  // 初回から、全取得集合 (一覧で取った Issue を含む) の未取得 parent も補完の対象にする (L6 §8.2 の 1)。
  for (const issue of byNumber.values()) if (issue.parent !== null) wanted.add(issue.parent);
  let pending = [...wanted].filter((n) => !byNumber.has(n));
  // 取得集合の祖先 (parent) を、null か取得済みに届くまで足す (工程への所属を導くため)。
  for (let round = 0; pending.length > 0; round += 1) {
    if (round >= MAX_ANCESTOR_ROUNDS) throw new Error("roadmap next: ancestors are too deep");
    const sorted = [...new Set(pending)].sort((a, b) => a - b);
    for (const { issue, node } of fetchByNumbers(graphql, budget, sorted)) note(issue, node);
    for (const n of sorted) if (!byNumber.has(n)) missing.add(n);
    pending = [...byNumber.values()]
      .map((i) => i.parent)
      .filter((p): p is number => p !== null && !byNumber.has(p) && !missing.has(p));
  }
  const issues = [...byNumber.values()]
    .sort((a, b) => a.number - b.number)
    .map((i) => withDraftReadiness(i, bodies.get(i.number) ?? "", options.draftEvidence));
  const derived = await (options.derive ?? deriveStageMembers)(
    roadmap,
    indexedSubIssueSource(issues),
  );
  if (!derived.ok) throw new Error("roadmap next: stage members are unavailable");
  const members: StageMembers = {};
  for (const stage of derived.stages) {
    // L6 §8.2 の 2: members = null は空にせず取得の失敗とする (fresh の結果や snapshot にしない)。
    if (stage.members === null)
      throw new Error(`roadmap next: members of ${stage.id} are unavailable`);
    members[stage.id] = stage.members;
  }
  const entryStatus: Record<string, EntryStatus> = {};
  const stageById = (id: string) => roadmap.stages.find((s) => s.id === id);
  for (const stage of roadmap.stages) {
    entryStatus[stage.id] = evaluateStageEntry(stage, {
      runCommand: options.runCommand,
      // L6 §4.1 の 5: 証跡の読み方が束縛されるまで、oracle の入口の条件は unknown (fail-close)。
      oracleVerdict: () => "unknown",
      parentIssueState: (n) => byNumber.get(n)?.state ?? "unknown",
      stageById,
      // L6 §4.1: 入口の評価全体の 30 秒は、注入した時計で実際の経過から求める (#2228)。
      nowMs: options.clock,
    });
  }
  const open = issues.filter((i) => i.state === "OPEN");
  return {
    input: {
      issues,
      roadmap,
      members,
      entryStatus,
      startStatus: options.startCheck({ open, assignees, prs }),
      prs,
      unplannedPrFailAfter: null,
      exemptLabels: [...DEFAULT_EXEMPT_LABELS],
    },
    stalls: stallsWithin(options, budget),
  };
}

const GH_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

/**
 * `gh api graphql`。repo は `{owner}` / `{repo}` の placeholder で gh に解決させる。
 * `NOT_FOUND` の error (番号指定で存在しない Issue) だけを許し、それ以外の error は throw する。
 */
export function createGhGraphqlRunner(cwd: string): GraphqlRunner {
  return (query, variables, timeoutMs) => {
    const args = ["api", "graphql", "-F", "owner={owner}", "-F", "name={repo}"];
    args.push("-f", `query=${query}`);
    for (const [key, value] of Object.entries(variables)) args.push("-f", `${key}=${value}`);
    let output: string;
    let nonZeroExit = false;
    try {
      output = execFileSync("gh", args, {
        cwd,
        encoding: "utf8",
        timeout: timeoutMs,
        env: ghCommandEnv(process.env),
        maxBuffer: GH_MAX_BUFFER_BYTES,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      // GraphQL の部分 error (NOT_FOUND) でも gh は非 0 で終わる。応答が JSON なら下で判定する。
      // timeout・signal・起動の失敗 (status が数値でない) は応答を受理せず必ず再 throw する。
      const failure = error as {
        stdout?: unknown;
        status?: unknown;
        signal?: unknown;
        code?: unknown;
      };
      if (typeof failure.status !== "number" || failure.status === 0) throw error;
      if (failure.signal !== null && failure.signal !== undefined) throw error;
      if (failure.code === "ETIMEDOUT") throw error;
      output = String(failure.stdout ?? "");
      if (output.trim() === "") throw error;
      nonZeroExit = true;
    }
    const parsed = JSON.parse(output) as unknown;
    const errors = list(record(parsed).errors).map(record);
    if (errors.some((e) => e.type !== "NOT_FOUND")) throw new Error("roadmap next: GraphQL errors");
    // 非 0 終了の応答は NOT_FOUND を 1 件以上含むときだけ成功として扱う (error なしの JSON は失敗)。
    if (nonZeroExit && errors.length === 0)
      throw new Error("roadmap next: gh failed without GraphQL errors");
    return parsed;
  };
}
