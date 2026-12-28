/**
 * 設計判断の採択記録 (append-only JSONL、PLAN-L7-428)。
 *
 * 正本は設計文書 / ADR (governance 正本 =
 * dev/docs/governance/design-decision-elicitation.md §共通ルール 7)。この log は
 * feedback lifecycle と同じ「append-only log を episodic 正本、DB は projection」
 * 方針の記録面で、Issue に紐づく採択内容と現在の設計位置を残す。
 */

import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureDir } from "../shared/fs.ts";

export const DESIGN_DECISION_LOG_PATH = ".ut-tdd/logs/design-decisions.jsonl";

export interface DesignDecisionRecord {
  recorded_at: string;
  issue_number: number;
  current_location: string;
  topic: string;
  options: string[];
  chosen: string;
  reason: string;
  session_id: string;
}

export interface DesignDecisionInput {
  issueNumber: number;
  currentLocation?: string;
  topic: string;
  options?: string[];
  chosen: string;
  reason: string;
  sessionId?: string;
  recordedAt?: string;
}

export function appendDesignDecision(
  repoRoot: string,
  input: DesignDecisionInput,
): DesignDecisionRecord {
  const record: DesignDecisionRecord = {
    recorded_at: input.recordedAt ?? new Date().toISOString(),
    issue_number: input.issueNumber,
    current_location: (input.currentLocation ?? "").trim(),
    topic: input.topic.trim(),
    options: (input.options ?? []).map((option) => option.trim()).filter(Boolean),
    chosen: input.chosen.trim(),
    reason: input.reason.trim(),
    session_id: (input.sessionId ?? "").trim(),
  };
  if (!Number.isSafeInteger(record.issue_number) || record.issue_number < 1) {
    throw new Error("issue_number must be a positive integer");
  }
  if (!record.topic) throw new Error("topic is required");
  if (!record.chosen) throw new Error("chosen is required");
  if (!record.reason) throw new Error("reason is required");
  const logPath = join(repoRoot, DESIGN_DECISION_LOG_PATH);
  ensureDir(dirname(logPath), { recursive: true });
  appendFileSync(logPath, `${JSON.stringify(record)}\n`, "utf8");
  return record;
}
