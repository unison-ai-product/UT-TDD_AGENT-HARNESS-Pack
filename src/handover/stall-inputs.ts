/**
 * 滞留の検出の入力の取得 (UTV4-FR-083、L6 stall-detection.md §8.2 の取得)。
 * ページ分割を最後まで辿る `fetchGithubSnapshot` と、`loadStalls` に渡す実 port の
 * `createStallPorts` を持つ。応答の変換は stall-snapshot.ts の純粋関数。
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runHookReadOnlyGit } from "../git/hook-read-only-git.ts";
import { ghCommandEnv } from "../github/gh-command.ts";
import type { StallCache, StallGithubSnapshot, StallLoadPorts } from "./stall-load.ts";
import {
  type Json,
  list,
  nodesOf,
  type RawGithub,
  record,
  text,
  toGithubSnapshot,
} from "./stall-snapshot.ts";

const MAX_PAGES = 5;
const MAX_EVENT_PAGES = 3;
const PAGE_SIZE = 100;
const CACHE_SCHEMA_VERSION = 1;
const CACHE_RELATIVE_PATH = join(".ut-tdd", "state", "stall-input-cache.json");
const GH_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const COMMENT_NODES = "nodes{author{login} createdAt body}";
const COMMENT_FIELDS = `comments(last:100){pageInfo{hasPreviousPage startCursor} ${COMMENT_NODES}}`;

export type GraphqlRunner = (
  query: string,
  variables: Record<string, string>,
  timeoutMs: number,
) => unknown;
export type RestRunner = (path: string, timeoutMs: number) => unknown;

export interface Runners {
  graphql: GraphqlRunner;
  rest: RestRunner;
}

export interface RepositorySlug {
  owner: string;
  name: string;
}

interface Budget {
  clock: () => number;
  deadline: number;
}

function remaining(budget: Budget): number {
  const left = budget.deadline - budget.clock();
  if (left <= 0) throw new Error("stall fetch timeout");
  return left;
}

/** 応答の connection。nodes と pageInfo が無ければ欠落として throw する (空として扱わない)。 */
function requireConnection(value: unknown, label: string): Json {
  const connection = record(value);
  if (!Array.isArray(connection.nodes) || Object.keys(record(connection.pageInfo)).length === 0) {
    throw new Error(`stall fetch: ${label} response is missing`);
  }
  return connection;
}

function connectionOf(response: unknown, field: string): Json {
  const data = record(record(response).data);
  const value = field === "search" ? data.search : record(data.repository)[field];
  return requireConnection(value, field);
}

interface PageSpec {
  query: string;
  variables: Record<string, string>;
  field: string;
}

/** cursor を最後まで辿る。上限のページ数を超える、または 1 ページでも失敗したら throw する。 */
function collectPages(graphql: GraphqlRunner, budget: Budget, spec: PageSpec): Json[] {
  const nodes: Json[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const variables: Record<string, string> = { ...spec.variables };
    if (cursor !== undefined) variables.cursor = cursor;
    const connection = connectionOf(graphql(spec.query, variables, remaining(budget)), spec.field);
    nodes.push(...nodesOf(connection));
    const pageInfo = record(connection.pageInfo);
    if (pageInfo.hasNextPage !== true) return nodes;
    cursor = text(pageInfo.endCursor);
    if (!cursor) throw new Error("stall fetch: pagination cursor is missing");
  }
  throw new Error(`stall fetch: ${spec.field} exceeds ${MAX_PAGES} pages`);
}

const PR_FIELDS = `id number state isDraft createdAt mergeable headRefOid headRefName baseRefName baseRef{branchProtectionRule{requiredStatusCheckContexts}} labels(first:50){pageInfo{hasNextPage} nodes{name}} ${COMMENT_FIELDS} timelineItems(last:100,itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT,READY_FOR_REVIEW_EVENT]){nodes{__typename ...on HeadRefForcePushedEvent{createdAt afterCommit{oid}} ...on ReadyForReviewEvent{createdAt}}} commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:100){pageInfo{hasNextPage} nodes{__typename ...on CheckRun{name conclusion completedAt} ...on StatusContext{context state createdAt}}}}}}}`;
const PRS_QUERY = `query($owner:String!,$name:String!,$cursor:String){repository(owner:$owner,name:$name){pullRequests(states:OPEN,first:25,after:$cursor){pageInfo{hasNextPage endCursor} nodes{${PR_FIELDS}}}}}`;
const ISSUES_QUERY = `query($q:String!,$cursor:String){search(query:$q,type:ISSUE,first:100,after:$cursor){pageInfo{hasNextPage endCursor} nodes{...on Issue{id number state ${COMMENT_FIELDS}}}}}`;
const MORE_COMMENTS_QUERY = `query($id:ID!,$before:String){node(id:$id){...on PullRequest{comments(last:100,before:$before){pageInfo{hasPreviousPage startCursor} ${COMMENT_NODES}}} ...on Issue{comments(last:100,before:$before){pageInfo{hasPreviousPage startCursor} ${COMMENT_NODES}}}}}`;

/** 最新 100 件に収まらないコメントを、前方の cursor で最後まで辿って全件にする。 */
function withAllComments(graphql: GraphqlRunner, budget: Budget, node: Json): Json {
  let comments = nodesOf(node.comments);
  let pageInfo = record(record(node.comments).pageInfo);
  for (let page = 1; pageInfo.hasPreviousPage === true; page += 1) {
    if (page >= MAX_PAGES) throw new Error(`stall fetch: comments exceed ${MAX_PAGES} pages`);
    const before = text(pageInfo.startCursor);
    if (!before) throw new Error("stall fetch: comment cursor is missing");
    const response = graphql(MORE_COMMENTS_QUERY, { id: text(node.id), before }, remaining(budget));
    const more = requireConnection(record(record(record(response).data).node).comments, "comments");
    comments = [...nodesOf(more), ...comments];
    pageInfo = record(more.pageInfo);
  }
  return { ...node, comments: { nodes: comments } };
}

function incompleteConnections(node: Json): boolean {
  const commit = record(record(nodesOf(node.commits)[0]).commit);
  const contexts = record(record(commit.statusCheckRollup).contexts);
  return [node.labels, contexts].some(
    (connection) => record(record(connection).pageInfo).hasNextPage === true,
  );
}

function fetchPullRequests(graphql: GraphqlRunner, budget: Budget, slug: RepositorySlug): Json[] {
  const variables = { owner: slug.owner, name: slug.name };
  const found = collectPages(graphql, budget, {
    query: PRS_QUERY,
    variables,
    field: "pullRequests",
  });
  return found.map((node) => {
    if (incompleteConnections(node))
      throw new Error(`stall fetch: PR #${node.number} is incomplete`);
    return withAllComments(graphql, budget, node);
  });
}

function fetchIssues(graphql: GraphqlRunner, budget: Budget, slug: RepositorySlug): Json[] {
  const q = `repo:${slug.owner}/${slug.name} is:issue is:open "lane-request"`;
  const spec: PageSpec = { query: ISSUES_QUERY, variables: { q }, field: "search" };
  return collectPages(graphql, budget, spec).map((node) => withAllComments(graphql, budget, node));
}

/** base ref ごとの必須 check 名: branch protection と ruleset の和集合。 */
function fetchRequiredContexts(
  runners: Runners,
  budget: Budget,
  scope: { slug: RepositorySlug; pullRequests: Json[] },
): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const node of scope.pullRequests) {
    const base = text(node.baseRefName);
    if (!base || result[base] !== undefined) continue;
    const rule = record(record(node.baseRef).branchProtectionRule);
    const fromProtection = list(rule.requiredStatusCheckContexts).map(text);
    const path = `repos/${scope.slug.owner}/${scope.slug.name}/rules/branches/${encodeURIComponent(base)}`;
    const fromRuleset = list(runners.rest(path, remaining(budget)))
      .map(record)
      .filter((entry) => entry.type === "required_status_checks")
      .flatMap((entry) => list(record(entry.parameters).required_status_checks))
      .map((check) => text(record(check).context));
    result[base] = [...new Set([...fromProtection, ...fromRuleset].filter(Boolean))];
  }
  return result;
}

function fetchPushEvents(rest: RestRunner, budget: Budget, slug: RepositorySlug): unknown[] {
  const events: unknown[] = [];
  for (let page = 1; page <= MAX_EVENT_PAGES; page += 1) {
    const path = `repos/${slug.owner}/${slug.name}/events?per_page=${PAGE_SIZE}&page=${page}`;
    const batch = list(rest(path, remaining(budget)));
    events.push(...batch);
    if (batch.length < PAGE_SIZE) break;
  }
  return events;
}

/**
 * L6 §8.2 の取得。OPEN の PR 全件と、lane-request を含む OPEN の Issue を取る。
 * 途中までのデータは返さず、不完全 (ページ超過・失敗・予算切れ) なら throw する。
 */
export function fetchGithubSnapshot(
  runners: Runners,
  slug: RepositorySlug,
  timing: { timeoutMs: number; clock: () => number },
): StallGithubSnapshot {
  const budget: Budget = { clock: timing.clock, deadline: timing.clock() + timing.timeoutMs };
  const pullRequests = fetchPullRequests(runners.graphql, budget, slug);
  const raw: RawGithub = {
    pullRequests,
    issues: fetchIssues(runners.graphql, budget, slug),
    pushEvents: fetchPushEvents(runners.rest, budget, slug),
    requiredContexts: fetchRequiredContexts(runners, budget, { slug, pullRequests }),
  };
  return toGithubSnapshot(raw);
}

function ghApi(args: string[], timeoutMs: number): unknown {
  const output = execFileSync("gh", ["api", ...args], {
    encoding: "utf8",
    timeout: timeoutMs,
    env: ghCommandEnv(process.env),
    maxBuffer: GH_MAX_BUFFER_BYTES,
    windowsHide: true,
  });
  return JSON.parse(String(output)) as unknown;
}

function runGhGraphql(
  query: string,
  variables: Record<string, string>,
  timeoutMs: number,
): unknown {
  const args = ["graphql", "-f", `query=${query}`];
  for (const [key, value] of Object.entries(variables)) args.push("-f", `${key}=${value}`);
  const parsed = ghApi(args, timeoutMs);
  if (list(record(parsed).errors).length > 0) throw new Error("stall fetch: GraphQL errors");
  return parsed;
}

function runGhRest(path: string, timeoutMs: number): unknown {
  return ghApi([path], timeoutMs);
}

function repositorySlug(repoRoot: string): RepositorySlug {
  const remote = String(
    runHookReadOnlyGit(["-C", repoRoot, "remote", "get-url", "origin"], {
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
    }),
  ).trim();
  const match = remote.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/i);
  if (!match?.[1] || !match[2]) throw new Error("origin remote is not a GitHub repository");
  return { owner: match[1], name: match[2] };
}

function readJsonFiles<T>(repoRoot: string, category: "requests" | "receipts"): T[] {
  const directory = join(repoRoot, ".ut-tdd", "review", category);
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(directory, name), "utf8")) as T);
}

export interface StallPortOptions {
  runners?: Runners;
  clock?: () => number;
  slug?: RepositorySlug;
}

/** `loadStalls` に渡す実 port。キャッシュは `.ut-tdd/state/stall-input-cache.json` (入力だけ)。 */
export function createStallPorts(repoRoot: string, options: StallPortOptions = {}): StallLoadPorts {
  const runners = options.runners ?? { graphql: runGhGraphql, rest: runGhRest };
  const clock = options.clock ?? Date.now;
  const slugOf = () => options.slug ?? repositorySlug(repoRoot);
  const cachePath = join(repoRoot, CACHE_RELATIVE_PATH);
  const label = () => {
    const slug = slugOf();
    return `${slug.owner}/${slug.name}`;
  };
  return {
    fetchGithub: (timeoutMs) => fetchGithubSnapshot(runners, slugOf(), { timeoutMs, clock }),
    readReviewRecords: () => ({
      reviewRequests: readJsonFiles(repoRoot, "requests"),
      reviewReceipts: readJsonFiles(repoRoot, "receipts"),
    }),
    readCache: (): StallCache | undefined => {
      try {
        const raw = record(JSON.parse(readFileSync(cachePath, "utf8")) as unknown);
        if (raw.schemaVersion !== CACHE_SCHEMA_VERSION || raw.repository !== label()) {
          return undefined;
        }
        const github = record(raw.github);
        if (!Array.isArray(github.prs) || !Array.isArray(github.issues)) return undefined;
        return { fetchedAt: text(raw.fetchedAt), github: github as unknown as StallGithubSnapshot };
      } catch {
        return undefined;
      }
    },
    writeCache: (cache) => {
      mkdirSync(join(repoRoot, ".ut-tdd", "state"), { recursive: true });
      const body = { schemaVersion: CACHE_SCHEMA_VERSION, repository: label(), ...cache };
      const temporary = `${cachePath}.tmp`;
      writeFileSync(temporary, `${JSON.stringify(body)}\n`, "utf8");
      renameSync(temporary, cachePath);
    },
  };
}
