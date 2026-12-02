import { join } from "node:path";

/** 実装 module の path。実行 snapshot (UT_TDD_TEST_EXECUTION_ROOT) の中を指す。 */
export function stallModulePath(): string {
  const executionRoot = process.env.UT_TDD_TEST_EXECUTION_ROOT;
  if (!executionRoot) throw new Error("The test execution snapshot is required");
  return join(executionRoot, "src", "handover", "stall-detection.ts");
}

/** L7 §2: now は 2026-11-30T12:00:00.000Z で固定する。 */
export const NOW = Date.parse("2026-11-30T12:00:00.000Z");

/** now の (min 分 sec 秒) 前を ISO で返す。 */
export function ago(min: number, sec = 0): string {
  return new Date(NOW - (min * 60 + sec) * 1000).toISOString();
}

export interface FixtureComment {
  author: string;
  createdAt: string;
  updatedAt?: string;
  body: string;
}

export interface FixturePr {
  number: number;
  state: "OPEN" | "MERGED" | "CLOSED";
  isDraft: boolean;
  headSha: string;
  headChangedAt: string | null;
  committedDate?: string;
  createdAt: string;
  readyAt: string;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  labels: string[];
  requiredChecks: { headSha: string; allSuccess: boolean; completedAt: string | null };
  comments: FixtureComment[];
}

export interface FixtureIssue {
  number: number;
  state: "OPEN" | "CLOSED";
  comments: FixtureComment[];
}

export interface FixtureRequest {
  memoryId: string;
  pr: number;
  exactHead: string;
  reviewRevision: string;
  authorFamily: "claude" | "codex";
  requestedAt: string;
}

export interface FixtureReceipt {
  memoryId: string;
  pr: number;
  head: string;
  reviewRevision: string;
  reviewerFamily: "claude" | "codex";
  kind: "acknowledged" | "in_review" | "verdict";
  verdict?: "PASS" | "PASS-WEAK" | "FLAG";
  at: string;
}

export interface FixtureThresholds {
  headMismatchMin?: number;
  mergeWaitMin?: number;
  readyNoRequestMin?: number;
  laneRequestMin?: number;
}

export interface FixtureInput {
  prs: FixturePr[];
  reviewRequests: FixtureRequest[];
  reviewReceipts: FixtureReceipt[];
  issues: FixtureIssue[];
  thresholds?: FixtureThresholds;
}

export interface StallItemShape {
  kind: string;
  subject: { type: string; number: number };
  lane: string;
  startedAt: string;
  elapsedMin: number;
  thresholdMin: number;
  status: string;
}

export interface StallModule {
  detectStalls: (input: FixtureInput, nowMs: number) => StallItemShape[];
  formatStallLines: (items: StallItemShape[]) => string[];
}

/** L7 §2: PR #301 の既定は OPEN、非 draft、head H1、ラベルなし、comments なし。 */
export function pr(overrides: Partial<FixturePr> = {}): FixturePr {
  return {
    number: 301,
    state: "OPEN",
    isDraft: false,
    headSha: "H1",
    headChangedAt: ago(60 * 24),
    createdAt: ago(60 * 48),
    // 既定では ready-no-request (15 分) に達しない新しい ready にする。
    readyAt: ago(1),
    mergeable: "MERGEABLE",
    labels: [],
    requiredChecks: { headSha: "H1", allSuccess: false, completedAt: null },
    comments: [],
    ...overrides,
  };
}

export function request(overrides: Partial<FixtureRequest> = {}): FixtureRequest {
  return {
    memoryId: "m1",
    pr: 301,
    exactHead: "H1",
    reviewRevision: "r1",
    authorFamily: "claude",
    requestedAt: ago(61),
    ...overrides,
  };
}

/** 既定は、request() に対する有効な PASS の受領 (別 family、同 memoryId・revision・head)。 */
export function receipt(overrides: Partial<FixtureReceipt> = {}): FixtureReceipt {
  return {
    memoryId: "m1",
    pr: 301,
    head: "H1",
    reviewRevision: "r1",
    reviewerFamily: "codex",
    kind: "verdict",
    verdict: "PASS",
    at: ago(50),
    ...overrides,
  };
}

export function comment(body: string, createdAt: string, author = "claude"): FixtureComment {
  return { author, createdAt, body };
}

export function input(overrides: Partial<FixtureInput> = {}): FixtureInput {
  return { prs: [], reviewRequests: [], reviewReceipts: [], issues: [], ...overrides };
}

/**
 * 実装 module を読む。test が static に import する review-dispatch.ts と同じ module graph で
 * 解決するため、literal の相対 path で import する (URL や絶対 path で読むと Windows で別の
 * module instance になり、002 の `DEFAULT_REVIEW_DISPATCH_SLA` の変更が実装に届かない)。
 */
export async function loadStallModule(): Promise<StallModule> {
  return (await import("../../src/handover/stall-detection.ts")) as unknown as StallModule;
}

export async function detect(value: FixtureInput): Promise<StallItemShape[]> {
  const module = await loadStallModule();
  return module.detectStalls(value, NOW);
}

export function kinds(items: StallItemShape[]): string[] {
  return items.map((item) => item.kind);
}

/** 契約の 7 項目 (L6 §7) のうち、startedAt 以外を取り出す。startedAt は必要な oracle で別に見る。 */
export function brief(items: StallItemShape[]) {
  return items.map((item) => ({
    kind: item.kind,
    subject: `${item.subject.type}#${item.subject.number}`,
    lane: item.lane,
    elapsedMin: item.elapsedMin,
    thresholdMin: item.thresholdMin,
    status: item.status,
  }));
}
