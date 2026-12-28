// refactor 判定の merge gate への組み込み (issue #1337)。

import { classifyPullRequestChanges } from "../github/design-protection.ts";
import { GH_COMMAND_TIMEOUT_MS, ghCommandEnv } from "../github/gh-command.ts";
import type { ReviewDispatchEntry } from "./review-dispatch.ts";

type ExecFileSync = typeof import("node:child_process").execFileSync;
type PlanChange =
  | { kind: "added"; path: string }
  | { kind: "modified"; path: string }
  | { kind: "deleted"; path: string }
  | { kind: "renamed"; from: string; path: string };

export interface RefactorJudgementGateDecision {
  target: boolean;
  ok: boolean;
  reasons: string[];
}

export function evaluateRefactorJudgementGate(
  changes: readonly PlanChange[],
  entries: readonly ReviewDispatchEntry[],
): RefactorJudgementGateDecision {
  if (classifyPullRequestChanges(changes) !== "implementation") {
    return { target: false, ok: true, reasons: [] };
  }

  const reasons = new Set<string>();
  for (const entry of entries) {
    if (entry.verdict == null) continue;
    if (entry.refactorJudgement === undefined) {
      reasons.add("refactor_judgement_missing");
    } else if (
      entry.refactorJudgement === "commit-tests-changed" ||
      entry.refactorJudgement === "none-rejected"
    ) {
      reasons.add(`refactor_judgement_rejected:${entry.refactorJudgement}`);
    }
  }
  const sortedReasons = [...reasons].sort();
  return { target: true, ok: sortedReasons.length === 0, reasons: sortedReasons };
}

export function readPullRequestChanges(pr: number, runGh: ExecFileSync): PlanChange[] {
  if (!Number.isInteger(pr) || pr <= 0) throw new Error("invalid_pr");
  const raw = runGh(
    "gh",
    [
      "api",
      `repos/{owner}/{repo}/pulls/${pr}/files`,
      "--paginate",
      "--jq",
      "[.[] | {filename, previous_filename, status}] | @json",
    ],
    {
      encoding: "utf8",
      timeout: GH_COMMAND_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
      env: ghCommandEnv(process.env),
    },
  );
  const output = String(raw).trim();
  if (output === "") throw new Error("invalid_response");
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    try {
      parsed = output.split(/\r?\n/).map((page) => JSON.parse(page));
    } catch {
      throw new Error("invalid_response");
    }
  }
  if (!Array.isArray(parsed)) throw new Error("invalid_response");
  const files = parsed.flat();
  if (files.length >= 3000) throw new Error("file_list_truncated");

  const changes: PlanChange[] = [];
  for (const item of files) {
    if (
      item === null ||
      typeof item !== "object" ||
      typeof item.filename !== "string" ||
      typeof item.status !== "string"
    ) {
      throw new Error("invalid_response");
    }
    const file = item as { filename: string; previous_filename?: unknown; status: string };
    if (file.status === "renamed") {
      if (typeof file.previous_filename !== "string" || file.previous_filename.length === 0) {
        throw new Error("invalid_response");
      }
      changes.push({ kind: "renamed", from: file.previous_filename, path: file.filename });
    } else if (file.status === "added") {
      changes.push({ kind: "added", path: file.filename });
    } else if (file.status === "removed") {
      changes.push({ kind: "deleted", path: file.filename });
    } else {
      changes.push({ kind: "modified", path: file.filename });
    }
  }
  return changes;
}
