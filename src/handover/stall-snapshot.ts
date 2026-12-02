/**
 * GitHub の応答から滞留の検出の入力への変換 (UTV4-FR-083、L6 stall-detection.md §8.2 の変換)。
 * 純粋関数だけを持つ。`gh` もファイルも時計も使わない。
 */
import { parseZonedTimestamp } from "../feedback/review-receipt-match.ts";
import type { StallComment, StallIssue, StallPr } from "./stall-detection.ts";
import type { StallGithubSnapshot } from "./stall-load.ts";

export type Json = Record<string, unknown>;

/** 取得した応答。`requiredContexts` は base ref の名前ごとの必須 check 名 (和集合)。 */
export interface RawGithub {
  pullRequests: unknown[];
  issues: unknown[];
  pushEvents: unknown[];
  requiredContexts: Record<string, string[]>;
}

export function record(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};
}

export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function nodesOf(connection: unknown): Json[] {
  return list(record(connection).nodes).map(record);
}

function toComments(connection: unknown): StallComment[] {
  return nodesOf(connection).map((node) => ({
    author: text(record(node.author).login),
    createdAt: text(node.createdAt),
    body: text(node.body),
  }));
}

/** 時刻の文字列のうち、最も遅い / 早いものを返す。不正な時刻は無視する。 */
function pickTime(values: unknown[], pick: "latest" | "earliest"): string | undefined {
  let best: { at: number; value: string } | undefined;
  for (const value of values) {
    const at = parseZonedTimestamp(value);
    if (at === undefined || typeof value !== "string") continue;
    const better = best === undefined || (pick === "latest" ? at > best.at : at < best.at);
    if (better) best = { at, value };
  }
  return best?.value;
}

/**
 * 現在の head の oid に対応づけられる更新だけを使う。(a) afterCommit が現在の head の force push、
 * (b) head が現在の head で ref が PR の head branch の PushEvent。選んだ更新が、その branch の
 * 既知のすべての更新 (他の head 宛てを含む) の中で最新でなければ null (events の遅延で最新を取り
 * こぼした可能性があり、過去の更新の時刻を採用しない)。該当が無ければ null。
 */
function headChangedAt(node: Json, pushEvents: Json[]): string | null {
  const head = text(node.headRefOid);
  const ref = `refs/heads/${text(node.headRefName)}`;
  const forcePushes = nodesOf(node.timelineItems).filter(
    (item) => item.__typename === "HeadRefForcePushedEvent",
  );
  const pushes = pushEvents.filter(
    (event) => event.type === "PushEvent" && text(record(event.payload).ref) === ref,
  );
  const known = [
    ...forcePushes.map((item) => ({
      head: text(record(item.afterCommit).oid),
      at: item.createdAt,
    })),
    ...pushes.map((event) => ({ head: text(record(event.payload).head), at: event.created_at })),
  ];
  const chosen = pickTime(
    known.filter((update) => update.head === head).map((update) => update.at),
    "latest",
  );
  const newest = pickTime(
    known.map((update) => update.at),
    "latest",
  );
  return chosen !== undefined && parseZonedTimestamp(chosen) === parseZonedTimestamp(newest)
    ? chosen
    : null;
}

interface CheckState {
  success: boolean;
  at: string | undefined;
}

/** 名前が同じ check が複数あれば、最も遅い完了のものを使う。 */
function latestCheck(contexts: Json[], name: string): CheckState | undefined {
  const matches = contexts
    .filter(
      (context) => (context.__typename === "CheckRun" ? context.name : context.context) === name,
    )
    .map((context): CheckState => {
      const isRun = context.__typename === "CheckRun";
      const at = isRun ? context.completedAt : context.createdAt;
      return {
        success: isRun ? context.conclusion === "SUCCESS" : context.state === "SUCCESS",
        at: typeof at === "string" ? at : undefined,
      };
    });
  matches.sort(
    (left, right) => (parseZonedTimestamp(right.at) ?? 0) - (parseZonedTimestamp(left.at) ?? 0),
  );
  return matches[0];
}

function requiredChecks(commit: Json, required: string[]): StallPr["requiredChecks"] {
  const contexts = nodesOf(record(record(commit.statusCheckRollup).contexts));
  const states = required.map((name) => latestCheck(contexts, name));
  const reported = states.filter((state): state is CheckState => state !== undefined);
  const allSuccess =
    required.length > 0 && reported.length === required.length && reported.every((s) => s.success);
  const times = reported.map((state) => state.at);
  const complete = allSuccess && times.every((value) => parseZonedTimestamp(value) !== undefined);
  return {
    headSha: text(commit.oid),
    allSuccess,
    completedAt: complete ? (pickTime(times, "latest") ?? null) : null,
  };
}

function toPr(node: Json, raw: RawGithub, pushEvents: Json[]): StallPr {
  const commit = record(record(nodesOf(node.commits)[0]).commit);
  const createdAt = text(node.createdAt);
  const readyEvents = nodesOf(node.timelineItems)
    .filter((item) => item.__typename === "ReadyForReviewEvent")
    .map((item) => item.createdAt);
  const required = raw.requiredContexts[text(node.baseRefName)] ?? [];
  return {
    number: Number(node.number),
    state: node.state as StallPr["state"],
    isDraft: node.isDraft === true,
    headSha: text(node.headRefOid),
    headChangedAt: headChangedAt(node, pushEvents),
    createdAt,
    readyAt: pickTime(readyEvents, "latest") ?? createdAt,
    mergeable: node.mergeable as StallPr["mergeable"],
    labels: nodesOf(node.labels).map((label) => text(label.name)),
    requiredChecks: requiredChecks(commit, required),
    comments: toComments(node.comments),
  };
}

/** L6 §8.2 の変換。OPEN の PR と Issue だけを、取得した全コメントとともに StallInput の GitHub の部分にする。 */
export function toGithubSnapshot(raw: RawGithub): StallGithubSnapshot {
  const pushEvents = raw.pushEvents.map(record);
  return {
    prs: raw.pullRequests
      .map(record)
      .filter((node) => node.state === "OPEN")
      .map((node) => toPr(node, raw, pushEvents)),
    issues: raw.issues
      .map(record)
      .filter((node) => node.state === "OPEN")
      .map(
        (node): StallIssue => ({
          number: Number(node.number),
          state: "OPEN",
          comments: toComments(node.comments),
        }),
      ),
  };
}
