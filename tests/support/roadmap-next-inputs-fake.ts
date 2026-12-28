/**
 * issue #2125 (FR-082 の取得の層) の test の共通 fixture。L6 §8.1 の snapshot の literal、
 * fake の GraphQL (repo の状態を持ち、呼び出しを記録する)、実 port の組み立て。
 */
import type { StallLoadPorts } from "../../src/handover/stall-load.ts";
import { createRoadmapNextPorts, type GraphqlRunner } from "../../src/roadmap/next-inputs.ts";
import type { Roadmap as SchemaRoadmap } from "../../src/roadmap/schema.ts";
import {
  commandOnly,
  defaultRoadmap,
  type IssueSpec,
  makeProject,
  type RoadmapNextInput,
  writeProjectFile,
} from "./roadmap-next-red-fixture.ts";
import { spec } from "./roadmap-next-red-harness.ts";
import { removeTestTree } from "./temp-tree.ts";

export const FETCHED_AT = "2026-11-30T23:00:00Z";
export const SELECTED_102 =
  "next: #102 lane=claude stage=S01 priority=P0 created=2026-11-20T00:00:00Z candidates=2 decided-by=priority runner-up=#101";
export const STALE_LINE = `stale: fetchedAt=${FETCHED_AT}`;
export const cliRoadmap = () => commandOnly(defaultRoadmap());

/** L6 §8.1 の snapshot (literal の形)。input は `lane` と `nowMs` を除いた入力。 */
export function snapshotText(
  input: RoadmapNextInput,
  over: { schema_version?: string; fetchedAt?: string; stalls?: string[] | null } = {},
): string {
  const { lane: _lane, nowMs: _nowMs, ...rest } = input;
  // 取得の層は全 Issue に isAc046Target を書く (L6 draft-issue-readiness §3)。
  const issues = rest.issues.map((i) => ({ isAc046Target: false, ...i }));
  return `${JSON.stringify({
    schema_version: over.schema_version ?? "roadmap-snapshot.v1",
    fetchedAt: over.fetchedAt ?? FETCHED_AT,
    input: { ...rest, issues },
    stalls: over.stalls === undefined ? [] : over.stalls,
  })}\n`;
}

export const baseSpecs = (): IssueSpec[] => [
  spec(101, { priority: "priority:P2", createdAt: "2026-11-01T00:00:00Z" }),
  spec(102, { priority: "priority:P0", createdAt: "2026-11-20T00:00:00Z" }),
];

export function withProject(
  files: Record<string, string>,
  body: (ctx: { dir: string; ghLog: string }) => void,
): void {
  const ctx = makeProject();
  try {
    // catalog (checkRoadmap) は package.json を読む。正本の欠陥と区別するため置く。
    writeProjectFile(ctx.dir, "package.json", "{}\n");
    for (const [path, text] of Object.entries(files)) writeProjectFile(ctx.dir, path, text);
    body(ctx);
  } finally {
    removeTestTree(ctx.dir);
  }
}

// ---- fake の GraphQL (repo の状態を持ち、呼び出しを記録する) ----

export interface FakeIssue {
  number: number;
  state?: "OPEN" | "CLOSED";
  createdAt?: string;
  labels?: string[];
  parent?: number | null;
  subIssueTotal?: number;
  blockedBy?: { number: number; state: "OPEN" | "CLOSED" }[];
  blockedByMore?: boolean;
  /** assignee の login。未指定なら応答に `assignees` の field を出さない (L6 §8.3 の順 1)。 */
  assignees?: string[];
}
export interface FakeRepo {
  issues: FakeIssue[];
  prs?: {
    number: number;
    body: string;
    isDraft?: boolean;
    labels?: string[];
    closing?: number[];
  }[];
  /** open の Issue の 1 ページの件数 (ページングの検査)。 */
  pageSize?: number;
  /** n 回目の呼び出し (1 始まり) で throw する。 */
  failAt?: number;
}

export function issueNode(i: FakeIssue) {
  return {
    number: i.number,
    state: i.state ?? "OPEN",
    createdAt: i.createdAt ?? "2026-11-15T00:00:00Z",
    labels: { pageInfo: { hasNextPage: false }, nodes: (i.labels ?? []).map((name) => ({ name })) },
    parent: i.parent === undefined || i.parent === null ? null : { number: i.parent },
    subIssuesSummary: { total: i.subIssueTotal ?? 0 },
    blockedBy: {
      pageInfo: { hasNextPage: i.blockedByMore === true },
      nodes: i.blockedBy ?? [],
    },
    ...(i.assignees === undefined
      ? {}
      : { assignees: { nodes: i.assignees.map((login) => ({ login })) } }),
  };
}

export function fakeGraphql(
  repo: FakeRepo,
  calls: { query: string; timeoutMs: number }[],
): GraphqlRunner {
  return (query, variables, timeoutMs) => {
    calls.push({ query, timeoutMs });
    if (repo.failAt !== undefined && calls.length === repo.failAt) throw new Error("fake gh fails");
    if (query.includes("issues(states:OPEN")) {
      const open = repo.issues.filter((i) => (i.state ?? "OPEN") === "OPEN");
      const size = repo.pageSize ?? 100;
      const start = variables.cursor === undefined ? 0 : Number(variables.cursor);
      const page = open.slice(start, start + size);
      const next = start + size < open.length;
      return {
        data: {
          repository: {
            issues: {
              pageInfo: { hasNextPage: next, endCursor: next ? String(start + size) : null },
              nodes: page.map(issueNode),
            },
          },
        },
      };
    }
    if (query.includes("pullRequests(states:OPEN")) {
      return {
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: (repo.prs ?? []).map((p) => ({
                number: p.number,
                isDraft: p.isDraft ?? false,
                body: p.body,
                labels: {
                  pageInfo: { hasNextPage: false },
                  nodes: (p.labels ?? []).map((name) => ({ name })),
                },
                closingIssuesReferences: {
                  pageInfo: { hasNextPage: false },
                  nodes: (p.closing ?? []).map((number) => ({ number })),
                },
              })),
            },
          },
        },
      };
    }
    const repository: Record<string, unknown> = {};
    for (const m of query.matchAll(/i(\d+): issue\(number:(\d+)\)/g)) {
      const found = repo.issues.find((i) => i.number === Number(m[2]));
      repository[`i${m[1]}`] = found === undefined ? null : issueNode(found);
    }
    return { data: { repository } };
  };
}

export const STAGE_PARENTS: FakeIssue[] = [
  { number: 900, subIssueTotal: 1, labels: ["lane:claude"] },
  { number: 910, subIssueTotal: 0, labels: ["lane:claude"] },
  { number: 920, subIssueTotal: 0, labels: ["lane:codex"] },
  { number: 930, subIssueTotal: 0, labels: ["lane:claude"] },
];

export const freeAll = (facts: { open: { number: number }[] }) =>
  Object.fromEntries(facts.open.map((i) => [i.number, "free" as const]));
export const noStalls: StallLoadPorts = {
  fetchGithub: () => ({ prs: [], issues: [] }),
  readReviewRecords: () => ({ reviewRequests: [], reviewReceipts: [] }),
  readCache: () => undefined,
  writeCache: () => undefined,
};
export const NOW = Date.parse("2026-12-01T00:00:00.000Z");

export function ports(
  dir: string,
  repo: FakeRepo,
  calls: { query: string; timeoutMs: number }[],
  extra: Parameters<typeof createRoadmapNextPorts>[2] = {},
) {
  return createRoadmapNextPorts(dir, cliRoadmap() as unknown as SchemaRoadmap, {
    graphql: fakeGraphql(repo, calls),
    clock: () => NOW,
    startCheck: freeAll,
    runCommand: () => ({ exit: 1 }),
    stallPorts: noStalls,
    ...extra,
  });
}
