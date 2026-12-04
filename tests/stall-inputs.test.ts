/**
 * Issue #2108: GitHub の取得 (UTV4-FR-083、L6 §8.2 の取得)。
 * `CANDIDATE-U-STALL-024` (fetchGithubSnapshot) と、`CANDIDATE-U-STALL-018` のファイルに載る port
 * (キャッシュ、repo の記録)。`gh` は呼ばず、GraphqlRunner / RestRunner のフェイクの応答列を使う。
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createStallPorts,
  fetchGithubSnapshot,
  type GraphqlRunner,
  type RestRunner,
} from "../src/handover/stall-inputs.ts";
import type { Json } from "../src/handover/stall-snapshot.ts";
import { ago } from "./support/stall-detection-fixture.ts";
import {
  check,
  commentNode,
  nodes,
  type PrNodeSpec,
  prNode,
  pushEvent,
} from "./support/stall-snapshot-fixture.ts";

const SLUG = { owner: "unison", name: "harness" };
const PAGE = 100;

interface FakeOptions {
  prPages?: number[][];
  prSpec?: (number: number) => PrNodeSpec;
  alwaysNext?: boolean;
  failOnCall?: number;
  incomplete?: number;
  /** PR #301 のコメント。最新 100 件を最初の応答に、残りを前方の cursor で返す。 */
  commentCount?: number;
  commentsNeverEnd?: boolean;
  /** 追加のコメント取得が node: null を返す (対象が消えた応答)。 */
  commentsGone?: boolean;
  issuePages?: number[][];
  ruleset?: string[];
  events?: Json[][];
}

function commentPage(from: number, to: number, hasPrevious: boolean): Json {
  return {
    pageInfo: { hasPreviousPage: hasPrevious, startCursor: `k${from}` },
    nodes: Array.from({ length: to - from }, (_, index) => commentNode(from + index)),
  };
}

function fakes(options: FakeOptions = {}) {
  const graphqlCalls: Array<{ query: string; variables: Record<string, string> }> = [];
  const restCalls: string[] = [];
  const prPages = options.prPages ?? [[301]];
  const issuePages = options.issuePages ?? [[50]];
  const total = options.commentCount ?? 3;
  const cursorIndex = (variables: Record<string, string>) =>
    variables.cursor === undefined ? 0 : Number(variables.cursor.slice(1));
  const graphql: GraphqlRunner = (query, variables) => {
    graphqlCalls.push({ query, variables });
    if (options.failOnCall === graphqlCalls.length) throw new Error("gh: failed");
    if (query.includes("pullRequests(states:OPEN")) {
      const index = cursorIndex(variables);
      const hasNextPage = options.alwaysNext === true || index + 1 < prPages.length;
      const numbers = prPages[Math.min(index, prPages.length - 1)] ?? [];
      return {
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage, endCursor: `c${index + 1}` },
              nodes: numbers.map((number) => {
                const node = prNode({ number, ...options.prSpec?.(number) });
                const big = number === 301 && total > PAGE;
                return {
                  ...node,
                  labels:
                    number === options.incomplete
                      ? { ...nodes([]), pageInfo: { hasNextPage: true } }
                      : node.labels,
                  comments: big ? commentPage(total - PAGE, total, true) : node.comments,
                };
              }),
            },
          },
        },
      };
    }
    if (query.includes("search(query")) {
      const index = cursorIndex(variables);
      const numbers = issuePages[Math.min(index, issuePages.length - 1)] ?? [];
      return {
        data: {
          search: {
            pageInfo: { hasNextPage: index + 1 < issuePages.length, endCursor: `c${index + 1}` },
            nodes: numbers.map((number) => ({
              id: `I_${number}`,
              number,
              state: "OPEN",
              comments: nodes([]),
            })),
          },
        },
      };
    }
    if (query.includes("node(id")) {
      if (options.commentsGone === true) return { data: { node: null } };
      const before = Number(variables.before?.slice(1));
      const from = Math.max(0, before - PAGE);
      const hasPrevious = options.commentsNeverEnd === true || from > 0;
      return { data: { node: { comments: commentPage(from, before, hasPrevious) } } };
    }
    throw new Error(`unexpected query: ${query.slice(0, 40)}`);
  };
  const rest: RestRunner = (path) => {
    restCalls.push(path);
    if (path.includes("/rules/branches/")) {
      const contexts = options.ruleset ?? [];
      return contexts.length === 0
        ? []
        : [
            { type: "deletion" },
            {
              type: "required_status_checks",
              parameters: { required_status_checks: contexts.map((context) => ({ context })) },
            },
          ];
    }
    const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
    return options.events?.[page - 1] ?? [];
  };
  return { runners: { graphql, rest }, graphqlCalls, restCalls };
}

const timing = (clock: () => number = () => 0) => ({ timeoutMs: 30_000, clock });
const fetchWith = (options: FakeOptions, clock?: () => number) =>
  fetchGithubSnapshot(fakes(options).runners, SLUG, timing(clock));

describe("Issue #2108: fetchGithubSnapshot (FR-083, L6 §8.2)", () => {
  it("CANDIDATE-U-STALL-024: pull request pages are followed to the end and joined", () => {
    const { runners, graphqlCalls } = fakes({ prPages: [[1, 2], [3]] });
    const snapshot = fetchGithubSnapshot(runners, SLUG, timing());
    expect(snapshot.prs.map((value) => value.number)).toEqual([1, 2, 3]);
    const listing = graphqlCalls.filter((call) => call.query.includes("pullRequests(states:OPEN"));
    expect(listing.map((call) => call.variables.cursor)).toEqual([undefined, "c1"]);
  });

  it("CANDIDATE-U-STALL-024: more than 5 pages throws instead of returning part of the data", () => {
    expect(() => fetchWith({ alwaysNext: true })).toThrow(/exceeds 5 pages/);
  });

  it("CANDIDATE-U-STALL-024: a failed page, an incomplete PR and an exhausted budget throw", () => {
    expect(() => fetchWith({ prPages: [[1], [2]], failOnCall: 2 })).toThrow(/failed/);
    expect(() => fetchWith({ prPages: [[1, 2]], incomplete: 2 })).toThrow(/PR #2 is incomplete/);
    let now = 0;
    const clock = () => {
      now += 11_000;
      return now;
    };
    expect(() => fetchWith({}, clock)).toThrow(/timeout/);
  });

  it("CANDIDATE-U-STALL-024: more than 100 comments are fetched back to the first one", () => {
    const snapshot = fetchWith({ commentCount: 150 });
    const comments = snapshot.prs.find((value) => value.number === 301)?.comments ?? [];
    expect(comments.map((value) => value.body)).toEqual(
      Array.from({ length: 150 }, (_, index) => `c${index}`),
    );
  });

  it("CANDIDATE-U-STALL-024: comments beyond 5 pages throw instead of dropping the oldest", () => {
    expect(() => fetchWith({ commentCount: 150, commentsNeverEnd: true })).toThrow(
      /comments exceed 5 pages/,
    );
  });

  it("CANDIDATE-U-STALL-024: a missing comment response throws instead of dropping the older comments", () => {
    expect(() => fetchWith({ commentCount: 150, commentsGone: true })).toThrow(
      /comments response is missing/,
    );
  });

  it("CANDIDATE-U-STALL-024: issues come from a lane-request search and its pages are joined", () => {
    const { runners, graphqlCalls } = fakes({ issuePages: [[50, 51], [52]] });
    const snapshot = fetchGithubSnapshot(runners, SLUG, timing());
    expect(snapshot.issues.map((value) => value.number)).toEqual([50, 51, 52]);
    const search = graphqlCalls.filter((call) => call.query.includes("search(query"));
    expect(search.map((call) => call.variables.q)).toEqual([
      'repo:unison/harness is:issue is:open "lane-request"',
      'repo:unison/harness is:issue is:open "lane-request"',
    ]);
    expect(search.map((call) => call.variables.cursor)).toEqual([undefined, "c1"]);
  });

  it("CANDIDATE-U-STALL-024: required check names are the union of protection and ruleset", () => {
    const run = (names: string[]) =>
      fetchGithubSnapshot(
        fakes({
          ruleset: ["B"],
          prSpec: () => ({ protection: ["A"], checks: names.map((name) => check({ name })) }),
        }).runners,
        SLUG,
        timing(),
      ).prs[0]?.requiredChecks.allSuccess;
    expect(run(["A", "B"])).toBe(true);
    expect(run(["A"])).toBe(false);
    expect(run(["B"])).toBe(false);
  });

  it("CANDIDATE-U-STALL-024: push events feed headChangedAt and more pages are read when full", () => {
    const filler = Array.from({ length: PAGE }, () => ({ type: "WatchEvent", created_at: ago(1) }));
    const { runners, restCalls } = fakes({ events: [filler, [pushEvent("H1", ago(10))]] });
    const snapshot = fetchGithubSnapshot(runners, SLUG, timing());
    expect(snapshot.prs[0]?.headChangedAt).toBe(ago(10));
    const pages = restCalls.filter((path) => path.includes("/events?"));
    expect(pages.map((path) => /[?&]page=(\d+)/.exec(path)?.[1])).toEqual(["1", "2"]);
  });
});

describe("Issue #2108: stall ports on files (FR-083, L6 §8.1)", () => {
  function root(): string {
    return mkdtempSync(join(tmpdir(), "ut-stall-ports-"));
  }

  it("CANDIDATE-U-STALL-018: the cache round-trips and rejects another repository or schema", () => {
    const dir = root();
    const ports = createStallPorts(dir, { slug: SLUG, runners: fakes().runners });
    expect(ports.readCache()).toBeUndefined();
    const cache = { fetchedAt: ago(5), github: { prs: [], issues: [] } };
    ports.writeCache(cache);
    expect(ports.readCache()).toEqual(cache);
    const other = createStallPorts(dir, { slug: { owner: "x", name: "y" } });
    expect(other.readCache()).toBeUndefined();
    const path = join(dir, ".ut-tdd", "state", "stall-input-cache.json");
    const stored = JSON.parse(readFileSync(path, "utf8")) as Json;
    writeFileSync(path, JSON.stringify({ ...stored, schemaVersion: 99 }));
    expect(ports.readCache()).toBeUndefined();
    writeFileSync(path, "{not json");
    expect(ports.readCache()).toBeUndefined();
  });

  it("CANDIDATE-U-STALL-018: review records come from the repo files and malformed JSON throws", () => {
    const dir = root();
    const ports = createStallPorts(dir, { slug: SLUG });
    expect(ports.readReviewRecords()).toEqual({ reviewRequests: [], reviewReceipts: [] });
    const requests = join(dir, ".ut-tdd", "review", "requests");
    mkdirSync(requests, { recursive: true });
    writeFileSync(join(requests, "a.json"), JSON.stringify({ memoryId: "m1", pr: 301 }));
    writeFileSync(join(requests, "ignored.txt"), "not json");
    expect(ports.readReviewRecords().reviewRequests).toEqual([{ memoryId: "m1", pr: 301 }]);
    writeFileSync(join(requests, "b.json"), "{broken");
    expect(() => ports.readReviewRecords()).toThrow();
  });

  it("CANDIDATE-U-STALL-018: fetchGithub goes through the injected runners with the remaining time", () => {
    const seen: number[] = [];
    const { runners } = fakes();
    const ports = createStallPorts(root(), {
      slug: SLUG,
      runners: {
        graphql: (query, variables, timeoutMs) => {
          seen.push(timeoutMs);
          return runners.graphql(query, variables, timeoutMs);
        },
        rest: (path, timeoutMs) => {
          seen.push(timeoutMs);
          return runners.rest(path, timeoutMs);
        },
      },
    });
    expect(ports.fetchGithub(30_000).prs.map((value) => value.number)).toEqual([301]);
    expect(seen.length).toBeGreaterThan(3);
    expect(seen.every((value) => value > 0 && value <= 30_000)).toBe(true);
  });
});
