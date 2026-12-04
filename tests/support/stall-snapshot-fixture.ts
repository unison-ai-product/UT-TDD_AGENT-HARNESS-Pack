import type { Json, RawGithub } from "../../src/handover/stall-snapshot.ts";
import { ago } from "./stall-detection-fixture.ts";

export const nodes = (items: unknown[]) => ({ nodes: items });

export interface CheckSpec {
  name?: string;
  type?: "CheckRun" | "StatusContext";
  success?: boolean;
  at?: string | null;
}

/** 応答の status check の 1 件 (CheckRun か StatusContext)。 */
export function check(spec: CheckSpec = {}): Json {
  const name = spec.name ?? "A";
  const ok = spec.success ?? true;
  const at = spec.at === undefined ? ago(30) : spec.at;
  return (spec.type ?? "CheckRun") === "CheckRun"
    ? { __typename: "CheckRun", name, conclusion: ok ? "SUCCESS" : "FAILURE", completedAt: at }
    : {
        __typename: "StatusContext",
        context: name,
        state: ok ? "SUCCESS" : "FAILURE",
        createdAt: at,
      };
}

export interface PrNodeSpec {
  number?: number;
  state?: string;
  headRefOid?: string;
  headRefName?: string;
  commitOid?: string;
  ready?: string[];
  forcePushed?: Array<{ at: string; after: string }>;
  checks?: Json[];
  comments?: Json[];
  protection?: string[];
  commentsConnection?: Json;
}

/** GraphQL の PullRequest node。 */
export function prNode(spec: PrNodeSpec = {}): Json {
  const timeline = [
    ...(spec.forcePushed ?? []).map((push) => ({
      __typename: "HeadRefForcePushedEvent",
      createdAt: push.at,
      afterCommit: { oid: push.after },
    })),
    ...(spec.ready ?? []).map((createdAt) => ({ __typename: "ReadyForReviewEvent", createdAt })),
  ];
  const head = spec.headRefOid ?? "H1";
  return {
    id: `PR_${spec.number ?? 301}`,
    number: spec.number ?? 301,
    state: spec.state ?? "OPEN",
    isDraft: false,
    createdAt: ago(60 * 48),
    mergeable: "MERGEABLE",
    headRefOid: head,
    headRefName: spec.headRefName ?? "feature/x",
    baseRefName: "main",
    baseRef: {
      branchProtectionRule: { requiredStatusCheckContexts: spec.protection ?? [] },
    },
    labels: nodes([{ name: "lane:codex" }, { name: "docs" }]),
    comments: spec.commentsConnection ?? nodes(spec.comments ?? []),
    timelineItems: nodes(timeline),
    commits: nodes([
      {
        commit: {
          oid: spec.commitOid ?? head,
          statusCheckRollup: { contexts: nodes(spec.checks ?? []) },
        },
      },
    ]),
  };
}

export function pushEvent(head: string, at: string, ref = "refs/heads/feature/x"): Json {
  return { type: "PushEvent", created_at: at, payload: { head, ref } };
}

/** 変換の入力。必須 check 名の既定は main の `A` と `B`。 */
export function raw(overrides: Partial<RawGithub> = {}): RawGithub {
  return {
    pullRequests: [],
    issues: [],
    pushEvents: [],
    requiredContexts: { main: ["A", "B"] },
    ...overrides,
  };
}

export function commentNode(index: number): Json {
  return { author: { login: `u${index}` }, createdAt: ago(1000 - index), body: `c${index}` };
}
