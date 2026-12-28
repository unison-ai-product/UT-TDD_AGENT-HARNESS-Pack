/**
 * `merge-hold` commit status の判定・書き込みと、`ut-tdd pr hold` / `release` (#2793)。
 * 契約は dev/docs/design/harness/L6-function-design/merge-readiness-required-check.md §7。
 * gh は port で注入する (実体は merge-hold-status-github.ts)。判定そのものは merge-hold.ts の `evaluateHold`。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { evaluateHold, extractIssueRefs, type HoldFacts } from "./merge-hold.ts";

export const MERGE_HOLD_CONTEXT = "merge-hold";
export const HOLD_LABEL = "hold";
const DESCRIPTION_LIMIT = 140;

/** port は同期でも非同期でもよい (実体の gh 実行は非同期、テストの fake は同期)。 */
export type MaybePromise<T> = T | Promise<T>;

export interface HoldPrView {
  headRefOid: string;
  state: string;
}

export interface CommitStatusEntry {
  context: string;
  state: string;
  description: string;
}

export interface HoldStatusPorts {
  viewPullRequest: (pr: number) => MaybePromise<HoldPrView>;
  readHoldFacts: (pr: number) => MaybePromise<HoldFacts>;
  /** その SHA を head に持つ open な PR の番号 (status は SHA 単位なので、同じ head を共有する PR を全部見る)。 */
  listOpenPullRequestsWithHead: (sha: string) => MaybePromise<number[]>;
  /** 新しい順。 */
  listCommitStatuses: (sha: string) => MaybePromise<CommitStatusEntry[]>;
  createCommitStatus: (input: {
    sha: string;
    context: string;
    state: "success" | "failure";
    description: string;
  }) => MaybePromise<void>;
}

export interface HoldStatusResult {
  pr: number;
  head: string;
  state: "success" | "failure" | null;
  reason: string;
  written: boolean;
}

function normalizeFacts(facts: HoldFacts): string {
  return JSON.stringify({
    labels: [...facts.prLabels].sort(),
    issues: [...facts.issues]
      .map((issue) => ({ n: issue.number, s: issue.state, l: [...issue.labels].sort() }))
      .sort((a, b) => a.n - b.n),
    unreadable: [...facts.unreadable].sort((a, b) => a - b),
    readable: facts.labelsReadable,
  });
}

async function safeReadFacts(ports: HoldStatusPorts, pr: number): Promise<HoldFacts> {
  try {
    return await ports.readHoldFacts(pr);
  } catch {
    return { prLabels: [], issues: [], unreadable: [], labelsReadable: false };
  }
}

function describe(reason: string, at: string): string {
  const suffix = ` at=${at}`;
  return `${reason.slice(0, DESCRIPTION_LIMIT - suffix.length)}${suffix}`;
}

/** description の `at=<t0>` を取り出す。無い・解釈できないときは null。 */
export function parseObservedAt(description: string): number | null {
  const match = /(?:^|\s)at=(\S+)/.exec(description);
  const time = match === null ? Number.NaN : Date.parse(match[1] ?? "");
  return Number.isNaN(time) ? null : time;
}

/** ページ送りで全件を集める。上限内に終端を確認できない場合は部分結果を返さない。 */
export async function collectPaged<T>(
  fetchPage: (page: number) => MaybePromise<T[]>,
  perPage: number,
  maxPages = 50,
): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const entries = await fetchPage(page);
    all.push(...entries);
    if (entries.length < perPage) return all;
    if (page === maxPages) throw new Error("pagination limit reached before terminal page");
  }
  return all;
}

interface Observation {
  head: string;
  /** PR 番号 → 事実。対象は `pr` と、同じ head を共有する open な PR。 */
  facts: Map<number, HoldFacts>;
}

async function observe(ports: HoldStatusPorts, pr: number): Promise<Observation> {
  const head = (await ports.viewPullRequest(pr)).headRefOid;
  const numbers = new Set([pr, ...(await ports.listOpenPullRequestsWithHead(head))]);
  const facts = new Map<number, HoldFacts>();
  for (const number of [...numbers].sort((a, b) => a - b)) {
    facts.set(number, await safeReadFacts(ports, number));
  }
  return { head, facts };
}

function snapshot(observation: Observation): string {
  return JSON.stringify([
    observation.head,
    [...observation.facts].map(([number, facts]) => [number, normalizeFacts(facts)]),
  ]);
}

/** SHA 単位の判定。同じ head の PR のどれか 1 つでも hold なら failure (自分の理由はそのまま、他の PR は `pr#N:` を付ける)。 */
function decideForSha(observation: Observation, pr: number): string[] {
  const reasons: string[] = [];
  for (const [number, facts] of observation.facts) {
    const decision = evaluateHold(facts);
    for (const reason of decision.reasons) {
      reasons.push(number === pr ? reason : `pr#${number}:${reason}`);
    }
  }
  return reasons;
}

/** §7 の処理 1〜4。PR の head の `merge-hold` を書く。status は SHA ごとなので判定も SHA 単位 (同じ head の PR を全部見る)。 */
export async function publishHoldStatus(input: {
  pr: number;
  /** resolve 時点で lock を取った head。指定すると、今の head が違うときは何も書かない (その SHA の分はその SHA 用の job がやる)。 */
  sha?: string;
  ports: HoldStatusPorts;
  now?: () => string;
}): Promise<HoldStatusResult> {
  const { pr, ports } = input;
  const t0 = input.now?.() ?? new Date().toISOString();
  const first = await observe(ports, pr);
  const head = first.head;
  if (input.sha !== undefined && head !== input.sha) {
    return { pr, head, state: null, reason: "head_moved_skipped", written: false };
  }
  const denied = decideForSha(first, pr);
  let state: "success" | "failure" = denied.length > 0 ? "failure" : "success";
  let reason = denied.length > 0 ? denied.join(",") : "no hold";
  if (state === "success" && snapshot(await observe(ports, pr)) !== snapshot(first)) {
    state = "failure";
    reason = "hold_facts_changed";
  }
  const latest = (await ports.listCommitStatuses(head)).find(
    (s) => s.context === MERGE_HOLD_CONTEXT,
  );
  const existingAt = latest === undefined ? null : parseObservedAt(latest.description);
  if (existingAt !== null && existingAt > Date.parse(t0)) {
    return { pr, head, state, reason: "stale_decision_skipped", written: false };
  }
  await ports.createCommitStatus({
    sha: head,
    context: MERGE_HOLD_CONTEXT,
    state,
    description: describe(reason, t0),
  });
  const final = await reconcileFailClosed({
    pr,
    head,
    posted: state,
    reason,
    ports,
    now: input.now,
  });
  return { pr, head, state: final.state, reason: final.reason, written: true };
}

const MAX_RECONCILE_ROUNDS = 3;

/** 再読み取りが失敗したら、success を残さず failure を投稿する (投稿の失敗だけは呼び出し元へ伝える)。 */
async function reconcileFailClosed(
  input: Parameters<typeof reconcileAfterPost>[0],
): Promise<{ state: "success" | "failure"; reason: string }> {
  try {
    return await reconcileAfterPost(input);
  } catch {
    const at = input.now?.() ?? new Date().toISOString();
    await input.ports.createCommitStatus({
      sha: input.head,
      context: MERGE_HOLD_CONTEXT,
      state: "failure",
      description: describe("reconcile_failed", at),
    });
    return { state: "failure", reason: "reconcile_failed" };
  }
}

/**
 * Actions 同士は workflow 単位の concurrency で直列化されるが、ローカル CLI (`pr hold` / `release`) とは
 * 競合しうる。確認と投稿は非原子的なので、並行する書き込みの古い判定が新しい判定の後に投稿されうる。投稿の後に現在の事実と最新の status を読み直し、
 * 食い違えば現在の事実から導いた status を投稿し直す。最終的な status は常に最新の事実に一致する
 * (排他ではなく収束。迷うときは failure)。
 */
async function reconcileAfterPost(input: {
  pr: number;
  head: string;
  posted: "success" | "failure";
  reason: string;
  ports: HoldStatusPorts;
  now?: () => string;
}): Promise<{ state: "success" | "failure"; reason: string }> {
  const { pr, head, ports } = input;
  let current = { state: input.posted, reason: input.reason };
  for (let round = 0; round < MAX_RECONCILE_ROUNDS; round += 1) {
    const observation = await observe(ports, pr);
    if (observation.head !== head) break;
    const denied = decideForSha(observation, pr);
    const desired: "success" | "failure" = denied.length > 0 ? "failure" : "success";
    const latest = (await ports.listCommitStatuses(head)).find(
      (s) => s.context === MERGE_HOLD_CONTEXT,
    );
    if (latest?.state === desired) break;
    const reason = denied.length > 0 ? denied.join(",") : "no hold";
    const at = input.now?.() ?? new Date().toISOString();
    await ports.createCommitStatus({
      sha: head,
      context: MERGE_HOLD_CONTEXT,
      state: desired,
      description: describe(`reconciled:${reason}`, at),
    });
    current = { state: desired, reason };
  }
  return current;
}

export interface HoldTarget {
  pr: number;
  sha: string;
}

/**
 * 全 open PR を対象にする。workflow は 1 本ずつ走り、待機中の run は新しい run に置き換えられうるので、
 * どの run も現在の事実から全 open PR の status を出し直す (落ちた run の分も次の run が補う)。
 * 同じ head を共有する PR は 1 件にまとめる (判定は SHA 単位で、共有する PR を全部見る)。
 */
export async function resolveAllOpenTargets(input: {
  listOpenPullRequests: (page: number) => MaybePromise<OpenPrEntry[]>;
  viewPullRequest: (pr: number) => MaybePromise<HoldPrView>;
}): Promise<{ targets: HoldTarget[]; failed: Array<{ pr: number; error: string }> }> {
  // 一覧の取得そのものの失敗は呼び出し元へ投げる (何も投稿しない)。
  const entries: OpenPrEntry[] = [];
  for (let page = 1; ; page += 1) {
    const page_ = await input.listOpenPullRequests(page);
    if (page_.length === 0) break;
    entries.push(...page_);
  }
  const seen = new Set<string>();
  const targets: HoldTarget[] = [];
  const failed: Array<{ pr: number; error: string }> = [];
  for (const entry of entries.sort((a, b) => a.number - b.number)) {
    try {
      const sha = entry.head?.sha ?? (await input.viewPullRequest(entry.number)).headRefOid;
      if (seen.has(sha)) continue;
      seen.add(sha);
      targets.push({ pr: entry.number, sha });
    } catch (error) {
      failed.push({
        pr: entry.number,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { targets, failed };
}

export interface PublishAllResult {
  results: HoldStatusResult[];
  failed: Array<{ pr: number; sha: string; error: string }>;
}

/** 全 open PR の status を head ごとに出す。1 つの head の失敗で他を止めず、失敗は最後にまとめて返す。 */
export async function publishAllHoldStatuses(input: {
  targets: HoldTarget[];
  ports: HoldStatusPorts;
  now?: () => string;
}): Promise<PublishAllResult> {
  const out: PublishAllResult = { results: [], failed: [] };
  for (const target of input.targets) {
    try {
      out.results.push(
        await publishHoldStatus({
          pr: target.pr,
          sha: target.sha,
          ports: input.ports,
          ...(input.now === undefined ? {} : { now: input.now }),
        }),
      );
    } catch (error) {
      out.failed.push({ ...target, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return out;
}

export interface OpenPrEntry {
  number: number;
  body: string;
  /** gh api の pulls 一覧が返す head。あれば PR ごとの `pr view` を省く。 */
  head?: { sha?: string };
}

/** `issues` event の対象 PR。open な PR を全ページ読み、Issue を Closes / Refs するものを選ぶ。 */
export async function resolveHoldTargets(input: {
  issue: number;
  listOpenPullRequests: (page: number) => MaybePromise<OpenPrEntry[]>;
}): Promise<number[]> {
  const targets: number[] = [];
  for (let page = 1; ; page += 1) {
    const entries = await input.listOpenPullRequests(page);
    if (entries.length === 0) break;
    for (const entry of entries) {
      if (extractIssueRefs(entry.body ?? "").includes(input.issue)) targets.push(entry.number);
    }
  }
  return targets.sort((a, b) => a - b);
}

export interface HoldActionPorts {
  addLabel: (pr: number, label: string) => MaybePromise<void>;
  removeLabel: (pr: number, label: string) => MaybePromise<void>;
  disableAutoMerge: (pr: number) => MaybePromise<void>;
  commentPullRequest: (pr: number, body: string) => MaybePromise<void>;
}

function writeHoldReceipt(
  repoRoot: string,
  receipt: { pr: number; action: "hold" | "release"; reason: string; at: string },
): string {
  // `.ut-tdd/review/receipts/` は review dispatch が読む (未知の kind は invalid_receipt_fields) ので別の置き場にする。
  const directory = join(repoRoot, ".ut-tdd", "review", "hold-receipts");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `pr-${receipt.pr}-${receipt.action}-${Date.parse(receipt.at)}.json`);
  writeFileSync(path, `${JSON.stringify({ receiptKind: "hold", ...receipt })}\n`, "utf8");
  return path;
}

/** hold ラベル、予約の同期解除、comment、receipt。 */
export async function holdPullRequest(input: {
  repoRoot: string;
  pr: number;
  reason: string;
  ports: HoldActionPorts;
  now?: () => string;
}): Promise<{ pr: number; receiptPath: string }> {
  const at = input.now?.() ?? new Date().toISOString();
  await input.ports.addLabel(input.pr, HOLD_LABEL);
  await input.ports.disableAutoMerge(input.pr);
  await input.ports.commentPullRequest(input.pr, `merge hold: ${input.reason}`);
  const receiptPath = writeHoldReceipt(input.repoRoot, {
    pr: input.pr,
    action: "hold",
    reason: input.reason,
    at,
  });
  return { pr: input.pr, receiptPath };
}

/** hold ラベルを外す。merge-readiness の再投稿 (L6 §5) は未実装 (PR-C) なので、ここでは行わない。 */
export async function releasePullRequest(input: {
  repoRoot: string;
  pr: number;
  ports: HoldActionPorts;
  now?: () => string;
}): Promise<{ pr: number; receiptPath: string }> {
  const at = input.now?.() ?? new Date().toISOString();
  await input.ports.removeLabel(input.pr, HOLD_LABEL);
  const receiptPath = writeHoldReceipt(input.repoRoot, {
    pr: input.pr,
    action: "release",
    reason: "",
    at,
  });
  return { pr: input.pr, receiptPath };
}
