/**
 * W1 (refs #2460): `pr merge` 入口の受入 (UTV4-AC-022 / 033 / 062) を、既存実装に対する
 * negative test で証拠にする。実装は変えていない。L7 の oracle 行は stage ④ 後に足す。
 *
 * - UTV4-AC-022 (a): hybrid で author と同 family の PASS verdict では merge しない。
 * - UTV4-AC-033 (a): reviewer が author と同 family、または依頼に対応しない (実在しない) receipt は
 *   型付き理由で deny する。(b): CI が green でない HEAD への PASS では merge しない。
 * - UTV4-AC-062 (a): verdict の無い merge は deny する (既存 U-RVMG-003 を引用、ここでは merge 未実行も確かめる)。
 */

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildDoctorResult } from "../src/doctor/result.ts";
import {
  canonicalizeReviewRequest,
  issueReviewRequest,
  projectReviewVerdict,
} from "../src/feedback/review-attestation.ts";
import {
  type GhPrMergePorts,
  type MergeGateFacts,
  runPrMerge,
} from "../src/feedback/review-merge-gate.ts";
import {
  beginReviewAttempt,
  hasTerminalReviewReceipt,
} from "../src/feedback/review-verdict-custody.ts";
import { noPocFacts } from "./fixtures/merge-ports.ts";
import { okAttestation } from "./support/review-attestation-namespaces.ts";

const head = "a".repeat(40);
const now = "2026-08-07T01:00:00.000Z";

const facts = (overrides: Partial<MergeGateFacts> = {}): MergeGateFacts => ({
  pr: 465,
  headSha: head,
  evaluatedHeadSha: head,
  state: "OPEN",
  checksGreen: true,
  isDraft: false,
  mergeable: "MERGEABLE",
  ...overrides,
});

function seed(
  root: string,
  input: {
    authorFamily: "claude" | "codex";
    reviewerFamily?: "claude" | "codex";
    receiptMemoryId?: string;
    verdict?: "PASS";
  },
): void {
  const requests = join(root, ".ut-tdd", "review", "requests");
  const receipts = join(root, ".ut-tdd", "review", "receipts");
  mkdirSync(requests, { recursive: true });
  mkdirSync(receipts, { recursive: true });
  writeFileSync(
    join(requests, "request.json"),
    JSON.stringify({
      memoryId: "review:465:head:1",
      pr: 465,
      exactHead: head,
      reviewRevision: "review-r1",
      authorFamily: input.authorFamily,
      requestedAt: "2026-08-07T00:30:00.000Z",
    }),
    "utf8",
  );
  if (input.reviewerFamily) {
    writeFileSync(
      join(receipts, "receipt.json"),
      JSON.stringify({
        memoryId: input.receiptMemoryId ?? "review:465:head:1",
        pr: 465,
        head,
        reviewRevision: "review-r1",
        reviewerFamily: input.reviewerFamily,
        kind: "verdict",
        verdict: input.verdict ?? "PASS",
        blockingFindings: [],
        at: "2026-08-07T00:45:00.000Z",
      }),
      "utf8",
    );
  }
}

function run(root: string, getFacts: () => MergeGateFacts = () => facts()) {
  let merged = false;
  const ports: GhPrMergePorts = {
    readAdmission: () => ({ author: "alice", admitter: "bob" }),
    readHoldFacts: () => ({ prLabels: [], issues: [], unreadable: [], labelsReadable: true }),
    readPolicyFacts: () => ({ changedPaths: [], statuses: [] }),
    readPocAdmissionFacts: noPocFacts,
    getPullRequest: getFacts,
    getPullRequestChanges: () => [],
    mergePullRequest: () => {
      merged = true;
    },
    checkBaselineConflict: () => null,
  };
  const result = runPrMerge({ repoRoot: root, pr: 465, now: () => now, ports });
  const log = readdirSync(join(root, ".ut-tdd", "logs")).find((name) => name.endsWith(".jsonl"));
  const last = log
    ? (JSON.parse(
        readFileSync(join(root, ".ut-tdd", "logs", log), "utf8")
          .trim()
          .split("\n")
          .at(-1) ?? "",
      ) as Record<string, unknown>)
    : null;
  return { result, merged, receipt: last };
}

function withRoot(body: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-ac-merge-"));
  try {
    body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("pr merge entry acceptance evidence (W1)", () => {
  it("UTV4-AC-022 (a): 著者と同 family の PASS verdict では merge せず、deny receipt を残す", () => {
    withRoot((root) => {
      seed(root, { authorFamily: "claude", reviewerFamily: "claude" });
      const out = run(root);
      expect(out.result.ok).toBe(false);
      expect(out.result.reason).toContain("same_family_reviewer");
      expect(out.merged).toBe(false);
      expect(out.receipt).toMatchObject({ decision: "deny", verdict: null });
    });
  });

  it("UTV4-AC-022 (a) 対照: 別 family の PASS は merge する (positive control)", () => {
    withRoot((root) => {
      seed(root, { authorFamily: "claude", reviewerFamily: "codex" });
      const out = run(root);
      expect(out.result.ok).toBe(true);
      expect(out.merged).toBe(true);
    });
  });

  it("UTV4-AC-033 (a): 依頼に対応しない receipt は orphan_receipt の型付き理由で deny する", () => {
    withRoot((root) => {
      seed(root, {
        authorFamily: "claude",
        reviewerFamily: "codex",
        receiptMemoryId: "review:465:head:nonexistent",
      });
      const out = run(root);
      expect(out.result.ok).toBe(false);
      expect(out.result.reason).toContain("orphan_receipt");
      expect(out.merged).toBe(false);
      expect(out.receipt).toMatchObject({ decision: "deny", verdict: null });
    });
  });

  it("UTV4-AC-033 (b): CI が green でない HEAD への PASS では merge しない", () => {
    withRoot((root) => {
      seed(root, { authorFamily: "claude", reviewerFamily: "codex" });
      const out = run(root, () => facts({ checksGreen: false }));
      expect(out.result.ok).toBe(false);
      expect(out.result.reason).toContain("state:verdict");
      expect(out.merged).toBe(false);
      expect(out.receipt).toMatchObject({ decision: "deny" });
    });
  });

  it("UTV4-AC-062 (a): verdict の無い依頼だけでは merge せず、deny receipt を残す", () => {
    withRoot((root) => {
      seed(root, { authorFamily: "claude" });
      const out = run(root);
      expect(out.result.ok).toBe(false);
      expect(out.result.reason).toContain("verdict");
      expect(out.merged).toBe(false);
      expect(out.receipt).toMatchObject({ decision: "deny", verdict: null });
    });
  });
});

describe("UTV4 AC trace on moved tests (code-size split)", () => {
  // trace: UTV4-AC-022 (d) 自由文に含まれる PASS を verdict として採用せず、receipt も merge 許可も作らない。
  it("U-AGBOUND-036: (f) verdict file の自由文 PASS は採用されず receipt を作らない", () => {
    const custodyRepo = mkdtempSync(join(tmpdir(), "agbound-036f-"));
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: custodyRepo, stdio: "ignore" });
      const issued = issueReviewRequest({
        repoRoot: custodyRepo,
        request: canonicalizeReviewRequest({
          memoryId: "memory:agbound-036f",
          pr: 1003,
          exactHead: "a".repeat(40),
          reviewRevision: "legacy-revision",
          authorFamily: "codex",
          requestedAt: "2026-10-15T00:00:00.000Z",
        }),
        strict: true,
      });
      if (!issued.ok) throw new Error(issued.reason);
      const attempt = beginReviewAttempt({
        repoRoot: custodyRepo,
        request: issued.request,
        provider: "claude",
        model: "claude-opus-5-5",
      });
      if (!attempt.ok) throw new Error(attempt.reason);
      // verdict envelope を持たない自由文。PASS を含むが、構造化 verdict ではない。
      writeFileSync(attempt.path, "Looks good to me. PASS\nVERDICT: PASS\n", "utf8");
      const result = projectReviewVerdict({
        repoRoot: custodyRepo,
        request: issued.request,
        attestation: {
          provider: "claude",
          model: "claude-opus-5-5",
          pr: issued.request.pr,
          head: issued.request.exactHead,
          reviewRevision: issued.request.reviewRevision,
          startedAt: "2026-10-15T00:00:00.000Z",
          completedAt: "2026-10-15T00:01:00.000Z",
          ...okAttestation(),
          attempt: attempt.attempt,
          invocationNonce: issued.request.invocationNonce,
        },
        verdictFile: attempt.path,
      });
      expect(result.ok).toBe(false);
      expect(hasTerminalReviewReceipt(custodyRepo, issued.request)).toBe(false);
      expect(existsSync(join(custodyRepo, ".ut-tdd", "review", "receipts"))).toBe(false);
    } finally {
      rmSync(custodyRepo, { recursive: true, force: true });
    }
  });

  // UTV4-AC-023: legacy (Bun / personal path) の green で current の failure を相殺しない。
  it("UTV4-AC-023: legacy checks green does not offset a current identity failure", () => {
    const result = buildDoctorResult({
      leadingMessages: ["doctor: mode=standalone"],
      checks: [
        { ok: true, messages: ["legacy-bun-toolchain - OK"] },
        { ok: true, messages: ["legacy-personal-path - OK"] },
        { ok: false, messages: ["current-identity - violation"] },
      ],
    });

    expect(result.ok).toBe(false);
    expect(result.messages).toContain("doctor: current-identity - violation");
  });
});
