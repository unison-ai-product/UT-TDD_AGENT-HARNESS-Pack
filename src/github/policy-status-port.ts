/**
 * 段 A の `harness-policy` status の gh 実装 (issue #2556 / #2840)。
 * 同じ head の status は 1 ページ (100 件) に収まるとは限らないので、全ページを新しい順に読む。
 */
import type { PolicyStatusEntry, PolicyStatusPort } from "./policy-guard-cli.ts";

export type RunGh = (args: readonly string[]) => Promise<string>;

const PAGE_SIZE = 100;
const MAX_PAGES = 50;

export function createGhPolicyStatusPort(repository: string, runGh: RunGh): PolicyStatusPort {
  return {
    async list(sha, context) {
      const found: PolicyStatusEntry[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const raw = await runGh([
          "api",
          `repos/${repository}/commits/${sha}/statuses?per_page=${PAGE_SIZE}&page=${page}`,
        ]);
        const rows = JSON.parse(raw) as {
          id: number;
          state: string;
          context: string;
          description?: string | null;
          target_url?: string | null;
          created_at?: string;
        }[];
        for (const row of rows)
          if (row.context === context)
            found.push({
              id: row.id,
              state: row.state,
              description: row.description ?? "",
              targetUrl: row.target_url ?? null,
              createdAt: row.created_at ?? "",
            });
        if (rows.length < PAGE_SIZE) return found;
      }
      throw new Error("statuses が多すぎて読み切れない");
    },
    async post({ sha, state, description, context, targetUrl }) {
      await runGh([
        "api",
        "--method",
        "POST",
        `repos/${repository}/statuses/${sha}`,
        "-f",
        `state=${state}`,
        "-f",
        `context=${context}`,
        "-f",
        `description=${description}`,
        ...(targetUrl ? ["-f", `target_url=${targetUrl}`] : []),
      ]);
    },
  };
}
