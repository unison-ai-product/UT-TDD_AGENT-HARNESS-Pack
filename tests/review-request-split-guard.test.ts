/**
 * W2 (refs #2470, issue #421): 同じ PR / HEAD に非終端の別 memoryId の review request が
 * 既にある場合、2 件目を provider 起動・request 追加の前に型付きで拒否する。
 * 受入: UTV4-AC-010 (a) 2 件目は実行の前に deny する / (b) canonical の memoryId 一致時は
 * 既存 request を再利用し request 数は変わらない。
 *
 * 単体は `findSplitReviewRequest` (src/feedback/review-request-split.ts)、
 * 入口は `ut-tdd claude --execute` (src/cli/delegation.ts) と `dispatchLiveReview`
 * (src/feedback/live-review-projection.ts) で検証する。
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { dispatchLiveReview } from "../src/feedback/live-review-projection.ts";
import {
  canonicalizeReviewRequest,
  issueReviewRequest,
  projectReviewVerdict,
  type ReviewAttestation,
  type ReviewAttestationRequest,
} from "../src/feedback/review-attestation.ts";
import { findSplitReviewRequest } from "../src/feedback/review-request-split.ts";
import {
  beginReviewAttempt,
  canonicalReviewRevision,
  hasTerminalReviewReceipt,
  reviewIdentityDigest,
} from "../src/feedback/review-verdict-custody.ts";
import { MODEL_IDS } from "../src/team/model-policy.ts";
import { okAttestation } from "./support/review-attestation-namespaces.ts";

const root = process.cwd();
const HEAD = "a".repeat(40);
const CANONICAL_MEMORY_ID = "memory:project:pr-410-closing-review-request";
const WRAPPER_MEMORY_ID = `review:410:${HEAD}:wrapper`;
const CODEX_AUTHOR_MODEL = MODEL_IDS.codex.luna;

function revisionFor(memoryId: string, pr = 410, exactHead = HEAD): string {
  const base = {
    memoryId,
    pr,
    exactHead,
    authorFamily: "codex" as const,
    authorModel: CODEX_AUTHOR_MODEL,
  };
  return canonicalReviewRevision({ ...base, reviewRevision: "" });
}

function requestInput(memoryId: string, pr = 410, exactHead = HEAD) {
  return canonicalizeReviewRequest({
    memoryId,
    pr,
    exactHead,
    reviewRevision: revisionFor(memoryId, pr, exactHead),
    authorFamily: "codex",
    authorModel: CODEX_AUTHOR_MODEL,
    requestedAt: "2026-12-10T00:00:00.000Z",
  });
}

function requestFiles(repoRoot: string): string[] {
  const dir = join(repoRoot, ".ut-tdd", "review", "requests");
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
}

function newGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "review-split-"));
  execFileSync("git", ["init", "--quiet"], { cwd: dir, stdio: "ignore" });
  // wrapper 入口は project identity (tracked ut-tdd.project.json) を要求するため fixture に同じ identity を載せる。
  copyFileSync(join(root, "ut-tdd.project.json"), join(dir, "ut-tdd.project.json"));
  execFileSync("git", ["add", "ut-tdd.project.json"], { cwd: dir, stdio: "ignore" });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "init",
      "--quiet",
    ],
    { cwd: dir, stdio: "ignore" },
  );
  return dir;
}

/** custody (attempt 完了・verdict・receipt) を揃えて、request を本物の終端にする。 */
function makeTerminal(repo: string, request: ReviewAttestationRequest): void {
  const attempt = beginReviewAttempt({
    repoRoot: repo,
    request,
    provider: "claude",
    model: "claude-opus-5-5",
  });
  if (!attempt.ok) throw new Error(attempt.reason);
  writeFileSync(
    attempt.path,
    [
      "schema_version: ut-tdd.review-verdict/v1",
      `request_digest: ${reviewIdentityDigest(request)}`,
      `attempt: ${attempt.attempt}`,
      `pr: ${request.pr}`,
      `exact_head: ${request.exactHead}`,
      `review_revision: ${request.reviewRevision}`,
      "reviewer_provider: claude",
      "reviewer_model: claude-opus-5-5",
      `invocation_nonce: ${request.invocationNonce}`,
      "VERDICT: PASS",
    ].join("\n"),
    "utf8",
  );
  const attestation: ReviewAttestation = {
    provider: "claude",
    model: "claude-opus-5-5",
    pr: request.pr,
    head: request.exactHead,
    reviewRevision: request.reviewRevision,
    startedAt: request.requestedAt,
    completedAt: "2026-12-10T00:01:00.000Z",
    ...okAttestation(),
    attempt: attempt.attempt,
    invocationNonce: request.invocationNonce,
  };
  const projected = projectReviewVerdict({
    repoRoot: repo,
    request,
    attestation,
    verdictFile: attempt.path,
  });
  if (!projected.ok) throw new Error(projected.reason);
}

/** live 入口で別 memoryId を出し、拒否の reason と副作用 (issueRequest / wake) が 0 であることを返す。 */
function liveAttempt(repo: string) {
  const issueRequest = vi.fn();
  const publishReviewWake = vi.fn();
  const result = dispatchLiveReview({
    repoRoot: repo,
    request: {
      memoryId: WRAPPER_MEMORY_ID,
      memoryPath: "memory/review.md",
      pr: 410,
      exactHead: HEAD,
      reviewRevision: revisionFor(WRAPPER_MEMORY_ID),
      authorFamily: "codex",
      authorModel: CODEX_AUTHOR_MODEL,
      requestedAt: "2026-12-10T00:00:00.000Z",
    },
    ports: {
      providerAvailable: () => true,
      validateSubject: () => ({ ok: true }),
      issueRequest,
      publishReviewWake,
    } as never,
  });
  return { result, issueRequest, publishReviewWake };
}

function splitVerdict(repo: string) {
  return findSplitReviewRequest({
    repoRoot: repo,
    request: { memoryId: WRAPPER_MEMORY_ID, pr: 410, exactHead: HEAD },
  });
}

function writeRequestFile(repo: string, name: string, text: string): void {
  const dir = join(repo, ".ut-tdd", "review", "requests");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), text, "utf8");
}

describe("W2 review request split guard (issue #421, UTV4-AC-010)", () => {
  it("CANDIDATE-U-RVSPLIT-001 UTV4-AC-010 (a): 非終端の canonical request が有る PR/HEAD へ別 memoryId の 2 件目を出すと、実行前に review_request_split で拒否し request を増やさない", () => {
    const repo = newGitRepo();
    try {
      const canonical = issueReviewRequest({
        repoRoot: repo,
        request: requestInput(CANONICAL_MEMORY_ID),
        strict: true,
      });
      if (!canonical.ok) throw new Error(canonical.reason);
      expect(requestFiles(repo)).toHaveLength(1);

      const verdict = findSplitReviewRequest({
        repoRoot: repo,
        request: { memoryId: WRAPPER_MEMORY_ID, pr: 410, exactHead: HEAD },
      });
      expect(verdict.ok).toBe(false);
      if (verdict.ok) return;
      expect(verdict.reason).toMatch(/^review_request_split:/);
      expect(verdict.reason).toContain(CANONICAL_MEMORY_ID);
      expect(requestFiles(repo)).toHaveLength(1);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-U-RVSPLIT-002 UTV4-AC-010 (a): 別 worktree の wrapper からでも、同じ git common dir の canonical request を解決して拒否する", () => {
    const main = newGitRepo();
    const wt = `${main}-wt`;
    try {
      execFileSync("git", ["-C", main, "worktree", "add", "--quiet", wt, "-b", "split-guard-wt"], {
        stdio: "ignore",
      });
      const canonical = issueReviewRequest({
        repoRoot: main,
        request: requestInput(CANONICAL_MEMORY_ID),
        strict: true,
      });
      if (!canonical.ok) throw new Error(canonical.reason);

      const wrapperRevision = revisionFor(WRAPPER_MEMORY_ID);
      const result = spawnSync(
        process.execPath,
        [
          join(root, "src", "cli.ts"),
          "claude",
          "--role",
          "blind-reviewer",
          "--task",
          "closing review",
          "--review-pr",
          "410",
          "--review-head",
          HEAD,
          "--review-revision",
          wrapperRevision,
          "--review-author-model",
          CODEX_AUTHOR_MODEL,
          "--review-author-family",
          "codex",
          "--review-author-model",
          CODEX_AUTHOR_MODEL,
          "--review-memory-id",
          WRAPPER_MEMORY_ID,
          "--execute",
        ],
        { cwd: wt, encoding: "utf8", timeout: 120_000 },
      );
      expect(result.status).not.toBe(0);
      expect(`${result.stderr}`).toMatch(/review_request_split/);
      expect(`${result.stderr}`).toContain(CANONICAL_MEMORY_ID);
      // 拒否は provider 起動と request 追加の前に起きる。
      expect(requestFiles(main)).toHaveLength(1);
      expect(existsSync(join(wt, ".ut-tdd", "review", "requests"))).toBe(false);
      expect(existsSync(join(main, ".ut-tdd", "review", "verdicts"))).toBe(false);
    } finally {
      rmSync(wt, { recursive: true, force: true });
      rmSync(main, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-U-RVSPLIT-003 UTV4-AC-010 (a): live 入口 dispatchLiveReview も、別 memoryId の 2 件目を issueRequest と wake の前に拒否する", () => {
    const repo = newGitRepo();
    try {
      const canonical = issueReviewRequest({
        repoRoot: repo,
        request: requestInput(CANONICAL_MEMORY_ID),
        strict: true,
      });
      if (!canonical.ok) throw new Error(canonical.reason);
      const issueRequest = vi.fn();
      const publishReviewWake = vi.fn();
      const result = dispatchLiveReview({
        repoRoot: repo,
        request: {
          memoryId: WRAPPER_MEMORY_ID,
          memoryPath: "memory/review.md",
          pr: 410,
          exactHead: HEAD,
          reviewRevision: revisionFor(WRAPPER_MEMORY_ID),
          authorFamily: "codex",
          authorModel: CODEX_AUTHOR_MODEL,
          requestedAt: "2026-12-10T00:00:00.000Z",
        },
        ports: {
          providerAvailable: () => true,
          validateSubject: () => ({ ok: true }),
          issueRequest,
          publishReviewWake,
        } as never,
      });
      expect(result).toMatchObject({ ok: false });
      expect(String((result as { reason?: string }).reason)).toMatch(/^review_request_split:/);
      expect(issueRequest).not.toHaveBeenCalled();
      expect(publishReviewWake).not.toHaveBeenCalled();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-U-RVSPLIT-004 UTV4-AC-010 (b): canonical と同じ memoryId の再入力は拒否せず、既存 request を再利用して request 数を変えない", () => {
    const repo = newGitRepo();
    try {
      const first = issueReviewRequest({
        repoRoot: repo,
        request: requestInput(CANONICAL_MEMORY_ID),
        strict: true,
      });
      if (!first.ok) throw new Error(first.reason);
      expect(
        findSplitReviewRequest({
          repoRoot: repo,
          request: { memoryId: CANONICAL_MEMORY_ID, pr: 410, exactHead: HEAD },
        }),
      ).toEqual({ ok: true });
      const again = issueReviewRequest({
        repoRoot: repo,
        request: requestInput(CANONICAL_MEMORY_ID),
        strict: true,
      });
      expect(again).toMatchObject({ ok: true, digest: first.digest });
      expect(requestFiles(repo)).toHaveLength(1);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-U-RVSPLIT-005 UTV4-AC-010 (b) 対照: request が 1 件だけの通常経路は拒否されない (single-request path unchanged)", () => {
    const repo = newGitRepo();
    try {
      expect(
        findSplitReviewRequest({
          repoRoot: repo,
          request: { memoryId: WRAPPER_MEMORY_ID, pr: 410, exactHead: HEAD },
        }),
      ).toEqual({ ok: true });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-U-RVSPLIT-006 UTV4-AC-010 (a) 境界: 別 PR / 別 HEAD の request は同じ PR/HEAD の split と見なさない", () => {
    const repo = newGitRepo();
    try {
      const other = issueReviewRequest({
        repoRoot: repo,
        request: requestInput(CANONICAL_MEMORY_ID, 999, "b".repeat(40)),
        strict: true,
      });
      if (!other.ok) throw new Error(other.reason);
      expect(
        findSplitReviewRequest({
          repoRoot: repo,
          request: { memoryId: WRAPPER_MEMORY_ID, pr: 410, exactHead: HEAD },
        }),
      ).toEqual({ ok: true });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-U-RVSPLIT-007 UTV4-AC-010 (a) 境界: custody が揃った終端の別 memoryId request は拒否しない", () => {
    const repo = newGitRepo();
    try {
      const done = issueReviewRequest({
        repoRoot: repo,
        request: requestInput(CANONICAL_MEMORY_ID),
        strict: true,
      });
      if (!done.ok) throw new Error(done.reason);
      makeTerminal(repo, done.request);
      expect(hasTerminalReviewReceipt(repo, done.request)).toBe(true);
      expect(splitVerdict(repo)).toEqual({ ok: true });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-U-RVSPLIT-008 UTV4-AC-010 (a) fail-close: 壊れた JSON の request は読み飛ばさず review_request_split_unreadable で拒否し、副作用が 0", () => {
    const repo = newGitRepo();
    try {
      writeRequestFile(repo, "broken.json", "{not json");
      expect(splitVerdict(repo)).toEqual({
        ok: false,
        reason: "review_request_split_unreadable:broken.json",
      });
      const live = liveAttempt(repo);
      expect(live.result).toMatchObject({
        ok: false,
        reason: "review_request_split_unreadable:broken.json",
      });
      expect(live.issueRequest).not.toHaveBeenCalled();
      expect(live.publishReviewWake).not.toHaveBeenCalled();
      const cli = spawnSync(
        process.execPath,
        [
          join(root, "src", "cli.ts"),
          "claude",
          "--role",
          "blind-reviewer",
          "--task",
          "closing review",
          "--review-pr",
          "410",
          "--review-head",
          HEAD,
          "--review-revision",
          revisionFor(WRAPPER_MEMORY_ID),
          "--review-author-model",
          CODEX_AUTHOR_MODEL,
          "--review-author-family",
          "codex",
          "--review-author-model",
          CODEX_AUTHOR_MODEL,
          "--review-memory-id",
          WRAPPER_MEMORY_ID,
          "--execute",
        ],
        { cwd: repo, encoding: "utf8", timeout: 120_000 },
      );
      expect(cli.status).not.toBe(0);
      expect(`${cli.stderr}`).toMatch(/review_request_split_unreadable:broken\.json/);
      expect(requestFiles(repo)).toEqual(["broken.json"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-U-RVSPLIT-009 UTV4-AC-010 (a) fail-close: 同じ PR/HEAD で memoryId が文字列でない request も読み飛ばさず拒否する", () => {
    const repo = newGitRepo();
    try {
      writeRequestFile(
        repo,
        "numeric.json",
        JSON.stringify({
          memoryId: 7,
          pr: 410,
          exactHead: HEAD,
          reviewRevision: "r",
          authorFamily: "codex",
          authorModel: CODEX_AUTHOR_MODEL,
        }),
      );
      expect(splitVerdict(repo)).toEqual({
        ok: false,
        reason: "review_request_split_unreadable:numeric.json",
      });
      const live = liveAttempt(repo);
      expect(live.result).toMatchObject({ ok: false });
      expect(live.issueRequest).not.toHaveBeenCalled();
      expect(live.publishReviewWake).not.toHaveBeenCalled();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-U-RVSPLIT-010 UTV4-AC-010 (a) fail-close: worktree 列挙が失敗したら例外にせず review_request_split_roots_failed で拒否し、呼び出し元 root へ退避しない", () => {
    const repo = mkdtempSync(join(tmpdir(), "review-split-badgit-"));
    try {
      // `.git` はあるが git が列挙できない root。別 root の非終端 request を見落として通してはならない。
      writeFileSync(join(repo, ".git"), "gitdir: ./does-not-exist\n", "utf8");
      expect(splitVerdict(repo)).toEqual({
        ok: false,
        reason: "review_request_split_roots_failed:review_input_worktree_enumeration_failed",
      });
      const live = liveAttempt(repo);
      expect(live.result).toMatchObject({
        ok: false,
        reason: "review_request_split_roots_failed:review_input_worktree_enumeration_failed",
      });
      expect(live.issueRequest).not.toHaveBeenCalled();
      expect(live.publishReviewWake).not.toHaveBeenCalled();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-U-RVSPLIT-011 UTV4-AC-010 (a) 非終端: {} だけの receipt・audit の無い孤立 receipt は終端ではなく、別 memoryId を拒否する", () => {
    for (const body of ["{}\n", '{"memoryId":"x","verdict":"PASS"}\n']) {
      const repo = newGitRepo();
      try {
        const pending = issueReviewRequest({
          repoRoot: repo,
          request: requestInput(CANONICAL_MEMORY_ID),
          strict: true,
        });
        if (!pending.ok) throw new Error(pending.reason);
        const receipts = join(repo, ".ut-tdd", "review", "receipts");
        mkdirSync(receipts, { recursive: true });
        writeFileSync(join(receipts, `${pending.digest}.json`), body, "utf8");
        expect(hasTerminalReviewReceipt(repo, pending.request)).toBe(false);
        const verdict = splitVerdict(repo);
        expect(verdict.ok).toBe(false);
        if (verdict.ok) return;
        expect(verdict.reason).toMatch(/^review_request_split:non_terminal_other_memory_for_head/);
        const live = liveAttempt(repo);
        expect(live.result).toMatchObject({ ok: false });
        expect(live.issueRequest).not.toHaveBeenCalled();
        expect(live.publishReviewWake).not.toHaveBeenCalled();
        expect(requestFiles(repo)).toHaveLength(1);
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    }
  });
});
