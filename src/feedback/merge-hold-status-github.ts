import { runGh } from "../github/gh-command.ts";
import { readGhHoldFactsAsync } from "./merge-hold-github.ts";
import {
  type CommitStatusEntry,
  collectPaged,
  type HoldActionPorts,
  type HoldStatusPorts,
  type OpenPrEntry,
} from "./merge-hold-status.ts";

async function ghJson<T>(args: string[]): Promise<T> {
  return JSON.parse(await runGh(args)) as T;
}

export function createGhHoldPorts(): HoldStatusPorts &
  HoldActionPorts & { listOpenPullRequests: (page: number) => Promise<OpenPrEntry[]> } {
  return {
    viewPullRequest: (pr) => ghJson(["pr", "view", String(pr), "--json", "headRefOid,state"]),
    readHoldFacts: (pr) => readGhHoldFactsAsync(pr, runGh),
    // 新しい順。対象 context の最新を見落とさないよう、ページ送りで全件を読む。
    listCommitStatuses: (sha) =>
      collectPaged<CommitStatusEntry>(
        (page) =>
          ghJson(["api", `repos/{owner}/{repo}/commits/${sha}/statuses?per_page=100&page=${page}`]),
        100,
      ),
    listOpenPullRequestsWithHead: async (sha) =>
      (
        await collectPaged<{ number: number; head?: { sha?: string } }>(
          (page) =>
            ghJson(["api", `repos/{owner}/{repo}/pulls?state=open&per_page=100&page=${page}`]),
          100,
        )
      )
        .filter((entry) => entry.head?.sha === sha)
        .map((entry) => entry.number),
    createCommitStatus: async ({ sha, context, state, description }) => {
      await runGh([
        "api",
        `repos/{owner}/{repo}/statuses/${sha}`,
        "-f",
        `state=${state}`,
        "-f",
        `context=${context}`,
        "-f",
        `description=${description}`,
      ]);
    },
    listOpenPullRequests: (page) =>
      ghJson(["api", `repos/{owner}/{repo}/pulls?state=open&per_page=100&page=${page}`]),
    addLabel: async (pr, label) =>
      void (await runGh(["pr", "edit", String(pr), "--add-label", label])),
    removeLabel: async (pr, label) =>
      void (await runGh(["pr", "edit", String(pr), "--remove-label", label])),
    disableAutoMerge: async (pr) =>
      void (await runGh(["pr", "merge", String(pr), "--disable-auto"])),
    commentPullRequest: async (pr, body) =>
      void (await runGh(["pr", "comment", String(pr), "--body", body])),
  };
}
