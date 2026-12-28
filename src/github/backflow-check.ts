/**
 * backflow 重複検査の実入口 (#2477、UTV4-AC-060 (a))。
 * 契約は dev/docs/design/harness/L6-function-design/label-control-hold-backflow.md §4.1。
 * 2 件目以降の backflow は、正の Issue への 1 件のコメント (event) として集める。
 */

import {
  type BackflowDuplicate,
  type BackflowIssueSnapshot,
  findBackflowDuplicates,
} from "./backflow-duplicates.ts";
import { runGh } from "./gh-command.ts";

/** gh issue list の --limit。これに達したら一覧が切れている可能性があるため不完全として扱う。 */
export const BACKFLOW_LIST_LIMIT = 1000;

export interface BackflowCheckPorts {
  /** 読めなければ throw する。 */
  listBackflowIssues(): Promise<BackflowIssueSnapshot[]>;
  /** 正の Issue の既存コメント本文。読めなければ throw する。 */
  listIssueComments(number: number): Promise<string[]>;
  commentOnIssue(number: number, body: string): Promise<void>;
}

export interface BackflowCheckOutcome {
  exitCode: number;
  findings: string[];
  posted: number[];
}

export function duplicateCommentLine(duplicates: number[]): string {
  return `backflow-duplicate: ${duplicates.map((n) => `#${n}`).join(", ")}`;
}

function failed(finding: string): BackflowCheckOutcome {
  return { exitCode: 1, findings: [finding], posted: [] };
}

function duplicateFindings(duplicates: BackflowDuplicate[]): string[] {
  return duplicates.map(
    (dup) => `backflow_duplicate:#${dup.duplicate}:canonical=#${dup.canonical}`,
  );
}

export async function runBackflowCheck(ports: BackflowCheckPorts): Promise<BackflowCheckOutcome> {
  let issues: BackflowIssueSnapshot[];
  try {
    issues = await ports.listBackflowIssues();
  } catch {
    return failed("backflow_issue_list_unreadable");
  }
  if (issues.length >= BACKFLOW_LIST_LIMIT) return failed("backflow_issue_list_truncated");

  const { duplicates, invalid } = findBackflowDuplicates(issues);
  const byCanonical = new Map<number, number[]>();
  for (const dup of duplicates) {
    byCanonical.set(dup.canonical, [...(byCanonical.get(dup.canonical) ?? []), dup.duplicate]);
  }

  // 不正な path が 1 件でもあれば、コメントは 1 件も付けない (L6 §4.1 (2))。
  if (invalid.length > 0) {
    return { exitCode: 1, findings: [...duplicateFindings(duplicates), ...invalid], posted: [] };
  }

  // 投稿の前に全コメントを読む。読めないまま一部だけ投稿しない。
  const existing = new Map<number, string[]>();
  try {
    for (const canonical of byCanonical.keys()) {
      existing.set(canonical, await ports.listIssueComments(canonical));
    }
  } catch {
    return failed("backflow_comments_unreadable");
  }

  const posted: number[] = [];
  for (const canonical of [...byCanonical.keys()].sort((a, b) => a - b)) {
    const line = duplicateCommentLine(byCanonical.get(canonical) ?? []);
    const already = (existing.get(canonical) ?? []).some((body) =>
      body.split(/\r?\n/).includes(line),
    );
    if (already) continue;
    await ports.commentOnIssue(canonical, line);
    posted.push(canonical);
  }

  const findings = duplicateFindings(duplicates);
  return { exitCode: findings.length > 0 ? 1 : 0, findings, posted };
}

/** gh を非同期で実行して stdout を返す関数。 */
export type RunGh = (args: readonly string[]) => Promise<string>;

function toSnapshot(value: unknown): BackflowIssueSnapshot {
  const item = value as {
    number?: unknown;
    state?: unknown;
    labels?: unknown;
    body?: unknown;
  } | null;
  if (
    typeof item !== "object" ||
    item === null ||
    typeof item.number !== "number" ||
    (item.state !== "OPEN" && item.state !== "CLOSED") ||
    !Array.isArray(item.labels)
  ) {
    throw new Error("backflow_issue_shape_invalid");
  }
  const labels = item.labels.map((label) => {
    const name = (label as { name?: unknown } | null)?.name;
    if (typeof name !== "string") throw new Error("backflow_issue_shape_invalid");
    return name;
  });
  return {
    number: item.number,
    state: item.state,
    labels,
    body: typeof item.body === "string" ? item.body : "",
  };
}

/** `gh` を使う既定の port。取得の失敗は throw し、runBackflowCheck が fail-close に扱う。 */
export function createGhBackflowPorts(run: RunGh = runGh): BackflowCheckPorts {
  return {
    async listBackflowIssues() {
      const parsed: unknown = JSON.parse(
        await run([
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
        ]),
      );
      if (!Array.isArray(parsed)) throw new Error("backflow_issue_list_unreadable");
      return parsed.map(toSnapshot);
    },
    async listIssueComments(number) {
      const parsed = JSON.parse(
        await run(["issue", "view", String(number), "--json", "comments"]),
      ) as { comments?: unknown } | null;
      if (!Array.isArray(parsed?.comments)) throw new Error("backflow_comments_unreadable");
      return parsed.comments.map((comment) => {
        const body = (comment as { body?: unknown } | null)?.body;
        if (typeof body !== "string") throw new Error("backflow_comments_unreadable");
        return body;
      });
    },
    async commentOnIssue(number, body) {
      await run(["issue", "comment", String(number), "--body", body]);
    },
  };
}
