import { describe, expect, it } from "vitest";
import {
  BACKFLOW_LIST_LIMIT,
  type BackflowCheckPorts,
  createGhBackflowPorts,
  runBackflowCheck,
} from "../src/github/backflow-check.ts";
import type { BackflowIssueSnapshot } from "../src/github/backflow-duplicates.ts";

const path = "dev/docs/design/harness/L6-function-design/a.md";

function backflow(number: number, designPath: string): BackflowIssueSnapshot {
  return {
    number,
    state: "OPEN",
    labels: ["backflow"],
    body: `### Design path\n\n${designPath}\n\n### Observed state\n\nx`,
  };
}

interface FakeRepo {
  issues: BackflowIssueSnapshot[];
  comments: Record<number, string[]>;
  posts: [number, string][];
}

function fakePorts(repo: FakeRepo): BackflowCheckPorts {
  return {
    listBackflowIssues: async () => repo.issues,
    listIssueComments: async (n) => repo.comments[n] ?? [],
    commentOnIssue: async (n, body) => {
      repo.posts.push([n, body]);
      repo.comments[n] = [...(repo.comments[n] ?? []), body];
    },
  };
}

describe("backflow-check の集約 (#2477 AC-060 a)", async () => {
  it("CANDIDATE-U-LBLCTL-017: 2 件目以降は正の Issue へ 1 件の event として付け、2 回目は再投稿しない", async () => {
    const repo: FakeRepo = {
      issues: [backflow(20, path), backflow(21, path), backflow(22, path)],
      comments: {},
      posts: [],
    };
    const first = await runBackflowCheck(fakePorts(repo));
    expect(repo.posts).toEqual([[20, "backflow-duplicate: #21, #22"]]);
    expect(first.exitCode).toBe(1);
    expect(first.findings).toEqual([
      "backflow_duplicate:#21:canonical=#20",
      "backflow_duplicate:#22:canonical=#20",
    ]);

    const second = await runBackflowCheck(fakePorts(repo));
    expect(repo.posts).toHaveLength(1);
    expect(second.posted).toEqual([]);
    expect(second.exitCode).toBe(1);
    expect(second.findings).toEqual(first.findings);
  });

  it("CANDIDATE-U-LBLCTL-017: 不正な Design path が 1 件でもあれば、有効な重複があってもコメントは 1 件も付けない (L6 §4.1 (2))", async () => {
    const repo: FakeRepo = {
      issues: [
        backflow(20, path),
        backflow(21, path),
        { number: 23, state: "OPEN", labels: ["backflow"], body: "### Observed state\n\nx" },
      ],
      comments: {},
      posts: [],
    };
    const outcome = await runBackflowCheck(fakePorts(repo));
    expect(repo.posts).toEqual([]);
    expect(outcome.posted).toEqual([]);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.findings).toContain("backflow_design_path_invalid:#23");
  });

  it("CANDIDATE-U-LBLCTL-018: 重複のない open の backflow はコメントも finding も出さず exit 0", async () => {
    const repo: FakeRepo = {
      issues: [backflow(20, path), backflow(22, "docs/other.md")],
      comments: {},
      posts: [],
    };
    const outcome = await runBackflowCheck(fakePorts(repo));
    expect(repo.posts).toEqual([]);
    expect(outcome).toEqual({ exitCode: 0, findings: [], posted: [] });
  });

  it("CANDIDATE-U-LBLCTL-019: 一覧を読めなければ重複なしとせず exit 1、投稿しない (gh の失敗・不正 JSON・配列でない応答)", async () => {
    const repo: FakeRepo = { issues: [], comments: {}, posts: [] };
    const throwing: BackflowCheckPorts = {
      ...fakePorts(repo),
      listBackflowIssues: async () => {
        throw new Error("gh exit 1");
      },
    };
    expect(await runBackflowCheck(throwing)).toEqual({
      exitCode: 1,
      findings: ["backflow_issue_list_unreadable"],
      posted: [],
    });

    for (const stdout of ["not json", '{"number":20}', "null"]) {
      const ports = createGhBackflowPorts(async () => stdout);
      expect(await runBackflowCheck(ports)).toEqual({
        exitCode: 1,
        findings: ["backflow_issue_list_unreadable"],
        posted: [],
      });
    }
    expect(repo.posts).toEqual([]);
  });

  it("CANDIDATE-U-LBLCTL-020: 一覧が上限ちょうどなら切れている可能性があり、読めないコメントには投稿しない", async () => {
    const repo: FakeRepo = {
      issues: Array.from({ length: BACKFLOW_LIST_LIMIT }, (_, i) =>
        backflow(i + 1, `docs/x-${i}.md`),
      ),
      comments: {},
      posts: [],
    };
    expect(await runBackflowCheck(fakePorts(repo))).toEqual({
      exitCode: 1,
      findings: ["backflow_issue_list_truncated"],
      posted: [],
    });

    const duplicated: FakeRepo = {
      issues: [backflow(20, path), backflow(21, path)],
      comments: {},
      posts: [],
    };
    const unreadableComments: BackflowCheckPorts = {
      ...fakePorts(duplicated),
      listIssueComments: async () => {
        throw new Error("gh exit 1");
      },
    };
    expect(await runBackflowCheck(unreadableComments)).toEqual({
      exitCode: 1,
      findings: ["backflow_comments_unreadable"],
      posted: [],
    });
    expect(duplicated.posts).toEqual([]);
  });

  it("gh の取得: 一覧は backflow ラベルの open を上限付きで読む", async () => {
    const calls: string[][] = [];
    const ports = createGhBackflowPorts(async (args) => {
      calls.push([...args]);
      return JSON.stringify([
        { number: 20, state: "OPEN", labels: [{ name: "backflow" }], body: "### Design path\n\nx" },
      ]);
    });
    const issues = await ports.listBackflowIssues();
    expect(calls[0]).toEqual([
      "issue",
      "list",
      "--label",
      "backflow",
      "--state",
      "open",
      "--limit",
      String(BACKFLOW_LIST_LIMIT),
      "--json",
      "number,state,labels,body",
    ]);
    expect(issues).toEqual([
      { number: 20, state: "OPEN", labels: ["backflow"], body: "### Design path\n\nx" },
    ]);
  });
});
