import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GhPrMergePorts, MergeGateFacts } from "../../src/feedback/review-merge-gate.ts";
import type { GitChange } from "../../src/github/git-diff.ts";
import { noHoldFacts, noPocFacts, noPolicyFacts } from "../fixtures/merge-ports.ts";

export const head = "a".repeat(40);
export const otherHead = "b".repeat(40);
export const now = "2026-08-07T01:00:00.000Z";

/** draft でも競合でもない open な PR の `gh pr view` 応答の共通部分。 */
export const openGhView = {
  headRefOid: head,
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
};

export function facts(overrides: Partial<MergeGateFacts> = {}): MergeGateFacts {
  return {
    pr: 465,
    headSha: head,
    evaluatedHeadSha: head,
    state: "OPEN",
    checksGreen: true,
    isDraft: false,
    mergeable: "MERGEABLE",
    ...overrides,
  };
}

export function seedReview(root: string, verdict?: "PASS" | "FLAG", reviewHead = head): void {
  const requests = join(root, ".ut-tdd", "review", "requests");
  const receipts = join(root, ".ut-tdd", "review", "receipts");
  mkdirSync(requests, { recursive: true });
  mkdirSync(receipts, { recursive: true });
  writeFileSync(
    join(requests, "request.json"),
    JSON.stringify({
      memoryId: "review:465:head:1",
      pr: 465,
      exactHead: reviewHead,
      reviewRevision: "review-r1",
      authorFamily: "claude",
      requestedAt: "2026-08-07T00:30:00.000Z",
    }),
    { encoding: "utf8", flag: "w" },
  );
  if (verdict) {
    writeFileSync(
      join(receipts, "receipt.json"),
      JSON.stringify({
        memoryId: "review:465:head:1",
        pr: 465,
        head: reviewHead,
        reviewRevision: "review-r1",
        reviewerFamily: "codex",
        kind: "verdict",
        verdict,
        blockingFindings: verdict === "FLAG" ? ["finding"] : [],
        at: "2026-08-07T00:45:00.000Z",
      }),
      { encoding: "utf8", flag: "w" },
    );
  }
}

export function writeRequest(
  root: string,
  input: {
    file: string;
    memoryId: string;
    reviewRevision: string;
    exactHead?: string;
    authorFamily?: "claude" | "codex";
  },
): void {
  const requests = join(root, ".ut-tdd", "review", "requests");
  mkdirSync(requests, { recursive: true });
  writeFileSync(
    join(requests, input.file),
    JSON.stringify({
      memoryId: input.memoryId,
      pr: 465,
      exactHead: input.exactHead ?? head,
      reviewRevision: input.reviewRevision,
      authorFamily: input.authorFamily ?? "claude",
      requestedAt: "2026-08-07T00:30:00.000Z",
    }),
    "utf8",
  );
}

export function writeVerdict(
  root: string,
  input: {
    file: string;
    memoryId: string;
    reviewRevision: string;
    verdict: "PASS" | "FLAG";
    head?: string;
    reviewerFamily?: "claude" | "codex";
  },
): void {
  const receipts = join(root, ".ut-tdd", "review", "receipts");
  mkdirSync(receipts, { recursive: true });
  writeFileSync(
    join(receipts, input.file),
    JSON.stringify({
      memoryId: input.memoryId,
      pr: 465,
      head: input.head ?? head,
      reviewRevision: input.reviewRevision,
      reviewerFamily: input.reviewerFamily ?? "codex",
      kind: "verdict",
      verdict: input.verdict,
      blockingFindings: input.verdict === "FLAG" ? ["finding"] : [],
      at: "2026-08-07T00:45:00.000Z",
    }),
    "utf8",
  );
}

export function seedHistoricalReview(root: string): void {
  writeRequest(root, {
    file: "old-request.json",
    memoryId: "review:465:old-head",
    exactHead: otherHead,
    reviewRevision: "review-old",
  });
  writeRequest(root, {
    file: "current-request.json",
    memoryId: "review:465:current-head",
    exactHead: head,
    reviewRevision: "review-current",
  });
  writeVerdict(root, {
    file: "old-flag.json",
    memoryId: "review:465:old-head",
    reviewRevision: "review-old",
    head: otherHead,
    verdict: "FLAG",
  });
  writeVerdict(root, {
    file: "current-pass.json",
    memoryId: "review:465:current-head",
    reviewRevision: "review-current",
    verdict: "PASS",
  });
}

export function ports(
  input: { getFacts?: () => MergeGateFacts; merge?: () => void } = {},
): GhPrMergePorts {
  return {
    readAdmission: () => ({ author: "alice", admitter: "bob" }),
    readHoldFacts: noHoldFacts,
    readPolicyFacts: noPolicyFacts,
    readPocAdmissionFacts: noPocFacts,
    getPullRequest: input.getFacts ?? (() => facts()),
    getPullRequestChanges: () => [],
    mergePullRequest: input.merge ?? (() => undefined),
    checkBaselineConflict: () => null,
  };
}

export function seedRefactorReview(
  root: string,
  input: {
    sourceCheckout?: boolean;
    headSha?: string;
    memoryId?: string;
    reviewRevision?: string;
    verdict?: "PASS" | "FLAG";
    refactorJudgement?: string;
  } = {},
): void {
  if (input.sourceCheckout !== false) {
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ utTdd: { artifactProfile: "source" } }),
      "utf8",
    );
  }
  const reviewHead = input.headSha ?? head;
  const memoryId = input.memoryId ?? "review:465:refactor";
  const reviewRevision = input.reviewRevision ?? "review-refactor";
  writeRequest(root, {
    file: `${memoryId.replaceAll(":", "-")}-request.json`,
    memoryId,
    exactHead: reviewHead,
    reviewRevision,
  });
  writeVerdict(root, {
    file: `${memoryId.replaceAll(":", "-")}-receipt.json`,
    memoryId,
    head: reviewHead,
    reviewRevision,
    verdict: input.verdict ?? "PASS",
  });
  if (input.refactorJudgement !== undefined) {
    const receiptPath = join(
      root,
      ".ut-tdd",
      "review",
      "receipts",
      `${memoryId.replaceAll(":", "-")}-receipt.json`,
    );
    const receiptValue = JSON.parse(readFileSync(receiptPath, "utf8")) as Record<string, unknown>;
    receiptValue.refactorJudgement = input.refactorJudgement;
    writeFileSync(receiptPath, JSON.stringify(receiptValue), "utf8");
  }
}

export function refactorPorts(
  input: { changes?: () => GitChange[]; getFacts?: () => MergeGateFacts; merge?: () => void } = {},
): GhPrMergePorts {
  return {
    ...ports(input),
    getPullRequestChanges: input.changes ?? (() => [{ kind: "modified", path: "src/a.ts" }]),
  };
}

export function receipt(root: string): Record<string, unknown> {
  const log = readdirSync(join(root, ".ut-tdd", "logs")).find((name) => name.endsWith(".jsonl"));
  if (!log) throw new Error("merge receipt not written");
  const text = readFileSync(join(root, ".ut-tdd", "logs", log), "utf8").trim();
  return JSON.parse(text.split("\n").at(-1) ?? "") as Record<string, unknown>;
}
