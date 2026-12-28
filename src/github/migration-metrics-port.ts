import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runGh } from "./gh-command.ts";
import type { MetricsPort, PrGraph, RawPr } from "./migration-metrics-collect.ts";
import type { DiffEntry, IssueRef, ReceiptRef, RunRef } from "./migration-metrics-types.ts";

const GRAPHQL = `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){
closingIssuesReferences(first:20){nodes{number createdAt}}
force:timelineItems(first:1,itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT]){totalCount}
base:timelineItems(first:1,itemTypes:[BASE_REF_CHANGED_EVENT]){totalCount}
files(first:100){totalCount nodes{path}}
commits(last:100){totalCount nodes{commit{oid message parents{totalCount}}}}}}}`;

function git(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...args],
      { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

/** `git diff -M --name-status` の出力を DiffEntry へ。C / T など未知の状態は M 扱い。 */
export function parseNameStatus(text: string): DiffEntry[] {
  const entries: DiffEntry[] = [];
  for (const line of text.split("\n")) {
    const cols = line.split("\t");
    const code = cols[0]?.[0];
    if (!code || cols.length < 2) continue;
    if (code === "R")
      entries.push({ status: "R", oldPath: cols[1] as string, path: cols[2] as string });
    else if (code === "A" || code === "D") entries.push({ status: code, path: cols[1] as string });
    else entries.push({ status: "M", path: cols[1] as string });
  }
  return entries;
}

function receiptsIn(dir: string): ReceiptRef[] {
  if (!existsSync(dir)) return [];
  const out: ReceiptRef[] = [];
  for (const name of readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()) {
    const data = JSON.parse(readFileSync(join(dir, name), "utf8")) as Partial<ReceiptRef>;
    if (typeof data.pr !== "number" || typeof data.verdict !== "string") continue;
    out.push({
      pr: data.pr,
      verdict: data.verdict,
      ...(data.reviewRevision ? { reviewRevision: data.reviewRevision } : {}),
    });
  }
  return out;
}

/** owner/name を 1 回だけ引いて使い回す。 */
function makeRepoId(): () => Promise<{ owner: string; name: string }> {
  let repo: { owner: string; name: string } | null = null;
  return async () => {
    if (!repo) {
      const raw = JSON.parse(await runGh(["repo", "view", "--json", "owner,name"])) as {
        owner: { login: string };
        name: string;
      };
      repo = { owner: raw.owner.login, name: raw.name };
    }
    return repo;
  };
}

/** gh / git を読み取りだけで呼ぶ実 port。 */
export function createGhMetricsPort(repoRoot: string): MetricsPort {
  const repoId = makeRepoId();
  return {
    async listMergedPrs(limit, range): Promise<RawPr[]> {
      const out = await runGh([
        "pr",
        "list",
        "--state",
        "merged",
        "--limit",
        String(limit),
        "--json",
        "number,createdAt,mergedAt,mergeCommit,body",
        ...(range ? ["--search", `merged:${range}`] : []),
      ]);
      const rows = JSON.parse(out) as Array<{
        number: number;
        createdAt: string;
        mergedAt: string;
        body: string;
        mergeCommit: { oid: string } | null;
      }>;
      return rows
        .filter((r) => r.mergeCommit)
        .map((r) => ({
          number: r.number,
          createdAt: r.createdAt,
          mergedAt: r.mergedAt,
          body: r.body ?? "",
          mergeCommit: (r.mergeCommit as { oid: string }).oid,
        }));
    },
    async listRuns(sha): Promise<RunRef[]> {
      const out = await runGh([
        "run",
        "list",
        "--workflow",
        "harness-check.yml",
        "--commit",
        sha,
        "--limit",
        "100",
        "--json",
        "databaseId,conclusion,headSha",
      ]);
      return JSON.parse(out) as RunRef[];
    },
    async prGraph(number): Promise<PrGraph> {
      const { owner, name } = await repoId();
      const out = await runGh([
        "api",
        "graphql",
        "-f",
        `query=${GRAPHQL}`,
        "-F",
        `o=${owner}`,
        "-F",
        `r=${name}`,
        "-F",
        `n=${number}`,
      ]);
      const pr = JSON.parse(out).data.repository.pullRequest as {
        closingIssuesReferences: { nodes: IssueRef[] };
        files: { totalCount: number; nodes: { path: string }[] };
        force: { totalCount: number };
        base: { totalCount: number };
        commits: {
          totalCount: number;
          nodes: { commit: { oid: string; message: string; parents: { totalCount: number } } }[];
        };
      };
      const complete = pr.commits.totalCount <= pr.commits.nodes.length;
      const files = pr.files.nodes.map((f) => f.path);
      // 100 件超は残りが見えない。docs 判定を誤らないよう docs 外の印を足す。
      if (pr.files.totalCount > files.length) files.push("<files-truncated>");
      return {
        files,
        commitsComplete: complete,
        closingIssues: pr.closingIssuesReferences.nodes,
        timeline: complete
          ? { forcePushed: pr.force.totalCount, baseChanged: pr.base.totalCount }
          : null,
        commits: pr.commits.nodes.map((n) => ({
          oid: n.commit.oid,
          message: n.commit.message,
          parents: n.commit.parents.totalCount,
        })),
      };
    },
    async diff(mergeCommit): Promise<DiffEntry[]> {
      return parseNameStatus(
        await git(repoRoot, ["diff", "-M", "--name-status", `${mergeCommit}^1`, mergeCommit]),
      );
    },
    async show(rev, path): Promise<string | null> {
      try {
        return await git(repoRoot, ["show", `${rev}:${path}`]);
      } catch {
        return null;
      }
    },
    async issue(number): Promise<IssueRef | null> {
      const { owner, name } = await repoId();
      const raw = JSON.parse(await runGh(["api", `repos/${owner}/${name}/issues/${number}`])) as {
        created_at: string;
        pull_request?: unknown;
      };
      return { number, createdAt: raw.created_at, isPullRequest: raw.pull_request !== undefined };
    },
    async commitDate(rev): Promise<string> {
      return (await git(repoRoot, ["show", "-s", "--format=%cI", rev])).trim();
    },
    readReceipts: () => receiptsIn(join(repoRoot, ".ut-tdd/review/receipts")),
  };
}
