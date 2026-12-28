import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { executeLiveReviewDelegation } from "../src/cli/review-live.ts";
import {
  consumeLiveReview,
  type LiveReviewCanonicalRequest,
} from "../src/feedback/live-review-projection.ts";
import { issueReviewRequest } from "../src/feedback/review-attestation.ts";
import { reviewIdentityDigest } from "../src/feedback/review-identity.ts";
import type { ClaudeReviewInboxEntry } from "../src/runtime/claude-memory-wake.ts";
import { ensureTrackedProjectIdentity } from "./support/project-identity-fixture.ts";
import { withReviewHome } from "./support/review-home-fixture.ts";

// 契約: dev/docs/design/harness/L6-function-design/live-review-author-model.md (Issue #2480)
// oracle: dev/docs/test-design/harness/L7-unit/L7-live-review-author-model-test-design.md (CANDIDATE-U-RVAUM-007, 008)

const head = "d".repeat(40);
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function fixture(request: LiveReviewCanonicalRequest) {
  const root = mkdtempSync(join(tmpdir(), "ut-rvaum-e2e-"));
  roots.push(root);
  ensureTrackedProjectIdentity(root, "fixture/rvaum-e2e");
  const memoryPath = join(root, ".ut-tdd", "memory", "feedback-rvaum.md");
  mkdirSync(join(root, ".ut-tdd", "memory"), { recursive: true });
  writeFileSync(
    memoryPath,
    [
      "---",
      "memory_id: memory:rvaum-e2e",
      "kind: feedback",
      'title: "rvaum"',
      "tags: []",
      "updated_at: 2026-12-10T00:00:00.000Z",
      "---",
      "review task",
    ].join("\n"),
    "utf8",
  );
  // live-dispatch と同じく strict で発行する (rv1- の revision が authorModel を含む v2 digest から導かれる)。
  const issued = issueReviewRequest({ repoRoot: root, request, strict: true });
  if (!issued.ok) throw new Error(issued.reason);
  const envelope: ClaudeReviewInboxEntry = {
    schemaVersion: "ut-tdd.claude-inbox/v3",
    purpose: "review",
    id: "memory:rvaum-e2e:review",
    memoryId: request.memoryId,
    body: "prose",
    originRuntime: "codex",
    operationId: "review-rvaum-e2e",
    targetWorkspaceId: "a".repeat(64),
    createdAt: "2026-12-10T00:00:00.000Z",
    requestDigest: issued.digest,
    requestPath: relative(root, issued.path),
    memoryPath: relative(root, memoryPath),
    pr: request.pr,
    exactHead: request.exactHead,
    reviewRevision: issued.request.reviewRevision,
    authorFamily: request.authorFamily,
  };
  return { root, memoryPath, envelope };
}

function stubProvider(provider: "claude" | "codex"): string {
  const binRoot = mkdtempSync(join(tmpdir(), "ut-rvaum-bin-"));
  roots.push(binRoot);
  const helper = join(binRoot, "write-verdict.cjs");
  writeFileSync(
    helper,
    String.raw`const fs = require("node:fs");
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { prompt += chunk; });
process.stdin.on("end", () => {
  const fields = [
    "schema_version", "request_digest", "attempt", "pr", "exact_head",
    "review_revision", "reviewer_provider", "reviewer_model", "invocation_nonce",
  ].map((key) => {
    const match = prompt.match(new RegExp("^" + key + ":\\s*(.*)$", "m"));
    return key + ": " + (match ? match[1].trim() : "");
  }).join("\n");
  fs.writeFileSync(process.env.UT_TDD_REVIEW_VERDICT_FILE, fields + "\nATTACK: fixture counter-example attempt\nVERDICT: PASS\n", "utf8");
  process.stdout.write("VERDICT: PASS\n");
});
`,
    "utf8",
  );
  const stub = join(binRoot, process.platform === "win32" ? `${provider}.cmd` : provider);
  writeFileSync(
    stub,
    process.platform === "win32"
      ? `@echo off\r\nif "%~1"=="--version" (echo ${provider} 0.0.0-stub& exit /b 0)\r\nnode "${helper}"\r\nexit /b 0\r\n`
      : `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${provider} 0.0.0-stub"; exit 0; fi\nexec node "${helper}"\n`,
    "utf8",
  );
  if (process.platform !== "win32") chmodSync(stub, 0o755);
  return stub;
}

describe("live review author model end to end (CANDIDATE-U-RVAUM-007/008)", () => {
  it("CANDIDATE-U-RVAUM-007: dispatch の v2 digest の request を、実際の委譲 CLI まで同じ identity で通す", () => {
    const request: LiveReviewCanonicalRequest = {
      memoryId: "memory:rvaum-e2e",
      pr: 303,
      exactHead: head,
      reviewRevision: "review-rvaum-e2e-1",
      authorFamily: "codex",
      authorModel: "gpt-6-luna",
      requestedAt: "2026-12-10T00:00:00.000Z",
    };
    const { root, memoryPath, envelope } = fixture(request);
    const stub = stubProvider("claude");
    const previous = process.env.UT_TDD_CLAUDE_BIN;
    process.env.UT_TDD_CLAUDE_BIN = stub;
    try {
      const result = consumeLiveReview({
        repoRoot: withReviewHome(root),
        envelope,
        ports: {
          providerAvailable: () => true,
          resolveTaskFile: () => memoryPath,
          runReview: ({ provider, args }) =>
            executeLiveReviewDelegation({
              repoRoot: root,
              provider,
              args,
              cliPath: join(process.cwd(), "src", "cli.ts"),
            }),
          publishReceipt: vi.fn(),
        },
      });
      expect(result, JSON.stringify(result)).toMatchObject({
        ok: true,
        projection: {
          receipt: {
            pr: 303,
            head,
            reviewerFamily: "claude",
            verdict: "PASS",
            reviewRevision: envelope.reviewRevision,
          },
        },
      });
      // 委譲 CLI が組み立て直した request も dispatch と同じ v2 identity = 同じ path に収まり、
      // 別 digest (v1) の request file を生まない。本文から再計算した digest は発行 digest と一致する。
      const requests = readdirSync(join(root, ".ut-tdd", "review", "requests"));
      expect(requests).toEqual([`${envelope.requestDigest}.json`]);
      const stored = JSON.parse(
        readFileSync(join(root, envelope.requestPath), "utf8"),
      ) as LiveReviewCanonicalRequest;
      expect(stored.authorModel).toBe("gpt-6-luna");
      expect(reviewIdentityDigest(stored)).toBe(envelope.requestDigest);
    } finally {
      if (previous === undefined) delete process.env.UT_TDD_CLAUDE_BIN;
      else process.env.UT_TDD_CLAUDE_BIN = previous;
    }
  }, 60_000);

  it("CANDIDATE-U-RVAUM-008: 委譲の入口は authorModel を含めた identity で revision を検証する", () => {
    const request: LiveReviewCanonicalRequest = {
      memoryId: "memory:rvaum-e2e",
      pr: 304,
      exactHead: head,
      reviewRevision: "review-rvaum-e2e-2",
      authorFamily: "codex",
      authorModel: "gpt-6.1-sol",
      requestedAt: "2026-12-10T00:00:00.000Z",
    };
    const { root, memoryPath, envelope } = fixture(request);
    const stub = stubProvider("claude");
    const previous = process.env.UT_TDD_CLAUDE_BIN;
    process.env.UT_TDD_CLAUDE_BIN = stub;
    try {
      const seen: string[][] = [];
      const result = consumeLiveReview({
        repoRoot: root,
        envelope,
        ports: {
          providerAvailable: () => true,
          resolveTaskFile: () => memoryPath,
          runReview: ({ provider, args }) => {
            seen.push([...args]);
            // authorModel を落とした args (旧い組み立て) は v1 digest となり invalid_review_revision になる
            const stripped = args.filter((arg) => !arg.startsWith("--review-author-model="));
            return executeLiveReviewDelegation({
              repoRoot: root,
              provider,
              args: stripped,
              cliPath: join(process.cwd(), "src", "cli.ts"),
            });
          },
          publishReceipt: vi.fn(),
        },
      });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toContain("--review-author-model=gpt-6.1-sol");
      expect(result).toMatchObject({ ok: false });
    } finally {
      if (previous === undefined) delete process.env.UT_TDD_CLAUDE_BIN;
      else process.env.UT_TDD_CLAUDE_BIN = previous;
    }
  }, 60_000);
});
