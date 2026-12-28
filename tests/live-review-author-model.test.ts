import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  consumeLiveReview,
  dispatchLiveReview,
  type LiveReviewCanonicalRequest,
  type LiveReviewProjectionPorts,
  type LiveReviewRequestInput,
  loadCanonicalLiveReviewRequest,
} from "../src/feedback/live-review-projection.ts";
import { issueReviewRequest } from "../src/feedback/review-attestation.ts";
import { canonicalJson, reviewIdentityDigest } from "../src/feedback/review-verdict-custody.ts";
import type { ClaudeReviewInboxEntry } from "../src/runtime/claude-memory-wake.ts";
import { authorModelDenial } from "../src/team/author-model.ts";

// 契約: dev/docs/design/harness/L6-function-design/live-review-author-model.md (Issue #2480)
// oracle: dev/docs/test-design/harness/L7-unit/L7-live-review-author-model-test-design.md

const head = "b".repeat(40);
const base: LiveReviewCanonicalRequest = {
  memoryId: "memory:rvaum",
  pr: 301,
  exactHead: head,
  reviewRevision: "review-rvaum-1",
  authorFamily: "codex",
  authorModel: "gpt-6.1-sol",
  requestedAt: "2026-12-10T00:00:00.000Z",
};
const live: LiveReviewRequestInput = { ...base, memoryPath: ".ut-tdd/memory/feedback-rvaum.md" };

function dispatchPorts(): LiveReviewProjectionPorts {
  return {
    validateSubject: () => ({ ok: true }),
    issueRequest: vi.fn(() => ({
      ok: true as const,
      request: base,
      path: ".ut-tdd/review/requests/x.json",
      digest: "x",
    })),
    providerAvailable: () => true,
    publishReviewWake: vi.fn(),
  };
}

function envelopeFor(root: string, memoryPath: string, digest: string, path: string) {
  const entry: ClaudeReviewInboxEntry = {
    schemaVersion: "ut-tdd.claude-inbox/v3",
    purpose: "review",
    id: "memory:rvaum:review",
    memoryId: base.memoryId,
    body: "prose",
    originRuntime: "codex",
    operationId: "review-rvaum",
    targetWorkspaceId: "a".repeat(64),
    createdAt: "2026-12-10T00:00:00.000Z",
    requestDigest: digest,
    requestPath: relative(root, path),
    memoryPath: relative(root, memoryPath),
    pr: base.pr,
    exactHead: base.exactHead,
    reviewRevision: base.reviewRevision,
    authorFamily: base.authorFamily,
  };
  return entry;
}

function consumePorts(runReview: () => never) {
  return {
    providerAvailable: vi.fn(() => true),
    resolveTaskFile: vi.fn(() => "task.md"),
    runReview,
    publishReceipt: vi.fn(),
  };
}

describe("live review author model (CANDIDATE-U-RVAUM)", () => {
  it("CANDIDATE-U-RVAUM-001: authorModel の不在は request を発行し、空白は発行せず拒否する", () => {
    const { authorModel: _omit, ...undeclared } = live;
    const issued = dispatchPorts();
    expect(dispatchLiveReview({ repoRoot: "repo", request: undeclared, ports: issued }).ok).toBe(
      true,
    );
    expect(issued.issueRequest).toHaveBeenCalledTimes(1);
    for (const authorModel of ["", "   "]) {
      const ports = dispatchPorts();
      expect(
        dispatchLiveReview({ repoRoot: "repo", request: { ...live, authorModel }, ports }),
      ).toEqual({ ok: false, reason: "review_author_model_required" });
      expect(ports.issueRequest).not.toHaveBeenCalled();
    }
  });

  it("CANDIDATE-U-RVAUM-002: family 不一致と未知の model (継承キー含む) を拒否し、正しい組は通す", () => {
    expect(authorModelDenial("codex", "claude-opus-5-5")).toBe(
      "review_author_model_family_mismatch",
    );
    expect(authorModelDenial("claude", "gpt-6.1-sol")).toBe("review_author_model_family_mismatch");
    for (const unknown of ["no-such-model", "toString", "__proto__"]) {
      expect(authorModelDenial("codex", unknown)).toBe("review_author_model_unknown");
    }
    expect(authorModelDenial("codex", "gpt-6.1-sol")).toBeUndefined();
    expect(authorModelDenial("claude", "claude-fable-5-2")).toBeUndefined();
    const ports = dispatchPorts();
    expect(
      dispatchLiveReview({
        repoRoot: "repo",
        request: { ...live, authorModel: "claude-opus-5-5" },
        ports,
      }),
    ).toEqual({ ok: false, reason: "review_author_model_family_mismatch" });
    expect(ports.issueRequest).not.toHaveBeenCalled();
  });

  it("CANDIDATE-U-RVAUM-003: authorModel は digest に束縛され、無い request の digest は変わらない", () => {
    const a = reviewIdentityDigest({ ...base, authorModel: "gpt-6.1-sol" });
    const b = reviewIdentityDigest({ ...base, authorModel: "gpt-6-luna" });
    const { authorModel: _omit, ...legacy } = base;
    const c = reviewIdentityDigest(legacy);
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
    // v1 の identity (authorModel 導入前の 5 項目 + schemaVersion) から計算した digest と一致する
    const v1 = {
      authorFamily: base.authorFamily,
      exactHead: base.exactHead,
      memoryId: base.memoryId,
      pr: base.pr,
      schemaVersion: "review-request/v1",
    };
    expect(c).toBe(createHash("sha256").update(canonicalJson(v1), "utf8").digest("hex"));
  });

  it("CANDIDATE-U-RVAUM-003: 発行 digest/path も authorModel に束縛され、authorModel だけ違う request が上書きし合わない", () => {
    const root = mkdtempSync(join(tmpdir(), "rvaum-003-"));
    try {
      const sol = issueReviewRequest({ repoRoot: root, request: base, strict: true });
      const luna = issueReviewRequest({
        repoRoot: root,
        request: { ...base, authorModel: "gpt-6-luna" },
        strict: true,
      });
      expect(sol.ok && luna.ok).toBe(true);
      if (!sol.ok || !luna.ok) return;
      expect(sol.digest).not.toBe(luna.digest);
      expect(sol.path).not.toBe(luna.path);
      expect(sol.request.reviewRevision).not.toBe(luna.request.reviewRevision);
      for (const issued of [sol, luna]) {
        const stored = JSON.parse(readFileSync(issued.path, "utf8")) as LiveReviewCanonicalRequest;
        // 2 本目の発行が 1 本目の path を上書きしていない
        expect(stored.authorModel).toBe(issued.request.authorModel);
        // 発行 digest = 保存本文から再計算した identity digest (v2) = path 名
        expect(reviewIdentityDigest(stored)).toBe(issued.digest);
        expect(issued.path.endsWith(`${issued.digest}.json`)).toBe(true);
        // 手を加えていない request は consume 側の canonical loader で読める
        const envelope = {
          ...envelopeFor(root, issued.path, issued.digest, issued.path),
          reviewRevision: issued.request.reviewRevision,
        };
        expect(loadCanonicalLiveReviewRequest({ repoRoot: root, envelope })).not.toBeNull();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-U-RVAUM-004: authorModel の無い旧 request は provider を起動せず止まる", () => {
    const root = mkdtempSync(join(tmpdir(), "rvaum-004-"));
    try {
      const memoryPath = join(root, ".ut-tdd", "memory", "feedback-rvaum.md");
      mkdirSync(join(root, ".ut-tdd", "memory"), { recursive: true });
      writeFileSync(memoryPath, "task", "utf8");
      const { authorModel: _omit, ...legacy } = base;
      const issued = issueReviewRequest({ repoRoot: root, request: legacy });
      expect(issued.ok).toBe(true);
      if (!issued.ok) return;
      const runReview = vi.fn() as unknown as () => never;
      expect(
        consumeLiveReview({
          repoRoot: root,
          envelope: envelopeFor(root, memoryPath, issued.digest, issued.path),
          ports: consumePorts(runReview),
        }),
      ).toEqual({ ok: false, reason: "review_author_model_required" });
      expect(runReview).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-U-RVAUM-005: persisted request の authorModel を書き換えると digest 不一致で止まる", () => {
    const root = mkdtempSync(join(tmpdir(), "rvaum-005-"));
    try {
      const memoryPath = join(root, ".ut-tdd", "memory", "feedback-rvaum.md");
      mkdirSync(join(root, ".ut-tdd", "memory"), { recursive: true });
      writeFileSync(memoryPath, "task", "utf8");
      const issued = issueReviewRequest({ repoRoot: root, request: base, strict: true });
      expect(issued.ok).toBe(true);
      if (!issued.ok) return;
      const stored = JSON.parse(readFileSync(issued.path, "utf8")) as Record<string, unknown>;
      writeFileSync(issued.path, JSON.stringify({ ...stored, authorModel: "gpt-6-luna" }), "utf8");
      const runReview = vi.fn() as unknown as () => never;
      const envelope = {
        ...envelopeFor(root, memoryPath, issued.digest, issued.path),
        reviewRevision: issued.request.reviewRevision,
      };
      expect(
        consumeLiveReview({ repoRoot: root, envelope, ports: consumePorts(runReview) }),
      ).toEqual({ ok: false, reason: "invalid_review_envelope" });
      expect(runReview).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-U-RVAUM-006: persisted request の鍵は 8 個か 7 個の完全一致で、余分な鍵は拒否する", () => {
    const root = mkdtempSync(join(tmpdir(), "rvaum-006-"));
    try {
      const memoryPath = join(root, ".ut-tdd", "memory", "feedback-rvaum.md");
      mkdirSync(join(root, ".ut-tdd", "memory"), { recursive: true });
      writeFileSync(memoryPath, "task", "utf8");
      const issued = issueReviewRequest({ repoRoot: root, request: base, strict: true });
      expect(issued.ok).toBe(true);
      if (!issued.ok) return;
      const stored = JSON.parse(readFileSync(issued.path, "utf8")) as Record<string, unknown>;
      expect(Object.keys(stored)).toHaveLength(8);
      writeFileSync(issued.path, JSON.stringify({ ...stored, extra: "x" }), "utf8");
      const runReview = vi.fn() as unknown as () => never;
      const envelope = {
        ...envelopeFor(root, memoryPath, issued.digest, issued.path),
        reviewRevision: issued.request.reviewRevision,
      };
      expect(
        consumeLiveReview({ repoRoot: root, envelope, ports: consumePorts(runReview) }),
      ).toEqual({ ok: false, reason: "invalid_review_envelope" });
      expect(runReview).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-U-RVAUM-009: consume は未知・別 family・空白の authorModel を、一致する digest と envelope でも拒否する", () => {
    const cases: Array<[string, string]> = [
      ["toString", "review_author_model_unknown"],
      ["claude-opus-5-5", "review_author_model_family_mismatch"],
      ["   ", "review_author_model_required"],
    ];
    for (const [authorModel, reason] of cases) {
      const root = mkdtempSync(join(tmpdir(), "rvaum-009-"));
      try {
        const memoryPath = join(root, ".ut-tdd", "memory", "feedback-rvaum.md");
        mkdirSync(join(root, ".ut-tdd", "memory"), { recursive: true });
        writeFileSync(memoryPath, "task", "utf8");
        const withModel: LiveReviewCanonicalRequest = { ...base, authorModel };
        const issued = issueReviewRequest({ repoRoot: root, request: withModel });
        expect(issued.ok).toBe(true);
        if (!issued.ok) return;
        const runReview = vi.fn() as unknown as () => never;
        expect(
          consumeLiveReview({
            repoRoot: root,
            envelope: envelopeFor(root, memoryPath, issued.digest, issued.path),
            ports: consumePorts(runReview),
          }),
        ).toEqual({ ok: false, reason });
        expect(runReview).not.toHaveBeenCalled();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
});
