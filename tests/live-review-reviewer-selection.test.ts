import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import { registerDelegationCommands } from "../src/cli/delegation.ts";
import {
  consumeLiveReview,
  type LiveReviewCanonicalRequest,
} from "../src/feedback/live-review-projection.ts";
import { reviewerAdmissionDenial } from "../src/feedback/review-admission-check.ts";
import { issueReviewRequest } from "../src/feedback/review-attestation.ts";
import type { ClaudeReviewInboxEntry } from "../src/runtime/claude-memory-wake.ts";
import { MODEL_IDS } from "../src/team/model-policy.ts";
import { highestRankModel, selectReviewerModel } from "../src/team/reviewer-tier.ts";

// 契約: dev/docs/design/harness/L6-function-design/blind-review-packet.md §4.3.1 (Issue #2480)
// oracle: dev/docs/test-design/harness/L7-unit/L7-blind-review-packet-test-design.md

vi.mock("../src/runtime/detect.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/runtime/detect.ts")>();
  return {
    ...actual,
    detectMode: () => ({
      mode: "hybrid" as const,
      claude: true,
      codex: true,
      currentRuntime: "codex" as const,
      availableRuntimes: ["claude", "codex"],
      missingRuntimes: [],
    }),
  };
});

const { fable, opus } = MODEL_IDS.claude;
const { frontier: sol, luna } = MODEL_IDS.codex;
const request = (authorModel: string): LiveReviewCanonicalRequest => ({
  memoryId: "memory:blpkt-live",
  pr: 302,
  exactHead: "c".repeat(40),
  reviewRevision: "review-blpkt-1",
  authorFamily: "codex",
  authorModel,
  requestedAt: "2026-12-10T00:00:00.000Z",
});

function consumeWith(authorModel: string, runReview: ReturnType<typeof vi.fn>) {
  const root = mkdtempSync(join(tmpdir(), "blpkt-live-"));
  try {
    const memoryPath = join(root, ".ut-tdd", "memory", "feedback-blpkt.md");
    mkdirSync(join(root, ".ut-tdd", "memory"), { recursive: true });
    writeFileSync(memoryPath, "task", "utf8");
    const req = request(authorModel);
    const issued = issueReviewRequest({ repoRoot: root, request: req });
    if (!issued.ok) throw new Error(issued.reason);
    const envelope: ClaudeReviewInboxEntry = {
      schemaVersion: "ut-tdd.claude-inbox/v3",
      purpose: "review",
      id: "memory:blpkt-live:review",
      memoryId: req.memoryId,
      body: "prose",
      originRuntime: "codex",
      operationId: "review-blpkt",
      targetWorkspaceId: "a".repeat(64),
      createdAt: "2026-12-10T00:00:00.000Z",
      requestDigest: issued.digest,
      requestPath: relative(root, issued.path),
      memoryPath: relative(root, memoryPath),
      pr: req.pr,
      exactHead: req.exactHead,
      reviewRevision: req.reviewRevision,
      authorFamily: req.authorFamily,
    };
    return consumeLiveReview({
      repoRoot: root,
      envelope,
      ports: {
        providerAvailable: () => true,
        resolveTaskFile: () => memoryPath,
        runReview: runReview as never,
        publishReceipt: vi.fn(),
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// 実際の委譲 CLI (provider=claude, runtime=codex) へ blind-reviewer の入口を通し、拒否・spawn・request 作成を観測する。
function delegate(extra: string[]): {
  stderr: string;
  exitCode?: number;
  spawns: number;
  made: boolean;
} {
  const root = mkdtempSync(join(tmpdir(), "blpkt-cli-"));
  execFileSync("git", ["init", "-q"], { cwd: root, windowsHide: true });
  const program = new Command();
  program.exitOverride();
  program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
  let spawns = 0;
  registerDelegationCommands(program, {
    gitHead: () => "c".repeat(7),
    resolveTaskText: (opts) => opts.task ?? null,
    runSessionStartSideEffects: () => {},
    taskFileOptionDescription: "read task text from file",
    writeHandoverWarnings: () => {},
    now: () => "2026-12-10T00:00:00.000Z",
    spawnSync: () => {
      spawns += 1;
      return { status: 0, signal: null } as never;
    },
  });
  const stderr: string[] = [];
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const previous = process.exitCode;
  process.exitCode = undefined;
  let exitCode: number | undefined;
  let made = false;
  try {
    program.parse([
      "node",
      "ut-tdd",
      "claude",
      "--role",
      "blind-reviewer",
      "--task",
      "probe",
      "--execute",
      "--review-pr",
      "302",
      "--review-head",
      "c".repeat(40),
      "--review-revision",
      "r1",
      "--review-author-family",
      "codex",
      ...extra,
    ]);
  } catch (error) {
    stderr.push(String((error as Error).message));
  } finally {
    exitCode = process.exitCode as number | undefined;
    process.exitCode = previous;
    cwd.mockRestore();
    err.mockRestore();
    out.mockRestore();
    made = existsSync(join(root, ".ut-tdd", "review", "requests"));
    rmSync(root, { recursive: true, force: true });
  }
  return { stderr: stderr.join(""), exitCode, spawns, made };
}

describe("live review reviewer selection (CANDIDATE-U-BLPKT-010..015)", () => {
  it("CANDIDATE-U-BLPKT-010: consume は request の authorModel を渡し、固定値を渡さない", () => {
    const runReview = vi.fn(() => ({ ok: false as const, reason: "stop" }));
    consumeWith(sol, runReview);
    const args = (runReview.mock.calls[0] as unknown as [{ args: string[] }])[0].args;
    expect(args).toContain(`--review-author-model=${sol}`);
    expect(args).not.toContain(`--review-author-model=${luna}`);
  });

  it("CANDIDATE-U-BLPKT-011: author 以上で最小の reviewer model を選び --model で渡す", () => {
    expect(selectReviewerModel("codex", sol)).toBe(fable);
    expect(selectReviewerModel("codex", luna)).toBe(opus);
    expect(selectReviewerModel("claude", fable)).toBe(sol);
    expect(selectReviewerModel("claude", opus)).toBe(sol);
    expect(selectReviewerModel("claude", "unknown-model")).toBeUndefined();
    expect(selectReviewerModel("codex", "toString")).toBeUndefined();
    const runReview = vi.fn(() => ({ ok: false as const, reason: "stop" }));
    consumeWith(sol, runReview);
    const args = (runReview.mock.calls[0] as unknown as [{ args: string[] }])[0].args;
    expect(args).toContain(`--model=${fable}`);
  });

  it("CANDIDATE-U-BLPKT-012: Sol 著に opus を明示した入口は reviewer_tier_below_author で拒否する", () => {
    const base = { authorFamily: "codex" as const, provider: "claude" as const, authorModel: sol };
    expect(reviewerAdmissionDenial({ ...base, model: opus })).toBe("reviewer_tier_below_author");
    expect(reviewerAdmissionDenial({ ...base, model: fable })).toBeUndefined();
  });

  it("CANDIDATE-U-BLPKT-013: authorModel が authorFamily の model でない入口は拒否する", () => {
    const base = { authorFamily: "codex" as const, provider: "claude" as const, model: fable };
    expect(reviewerAdmissionDenial({ ...base, authorModel: opus })).toBe(
      "review_author_model_family_mismatch",
    );
    expect(reviewerAdmissionDenial({ ...base, authorModel: "toString" })).toBe(
      "review_author_model_unknown",
    );
  });

  it("CANDIDATE-U-BLPKT-014: 複数 model の最上位の rank を返し、未知を含めば undefined", () => {
    expect(highestRankModel([luna, sol])).toBe(sol);
    expect(highestRankModel([sol, luna])).toBe(sol);
    expect(highestRankModel([opus, fable])).toBe(fable);
    expect(highestRankModel([fable, opus])).toBe(fable);
    expect(highestRankModel(["unknown-model", sol])).toBeUndefined();
    expect(highestRankModel([luna, "unknown-model"])).toBeUndefined();
    expect(highestRankModel([])).toBeUndefined();
  });

  it("CANDIDATE-U-BLPKT-015: 選定した model が失敗しても別の model で再実行せず失敗を返す", () => {
    const failure = { ok: false as const, reason: "reviewer_usage_limit" };
    const runReview = vi.fn(() => failure);
    expect(consumeWith(sol, runReview)).toEqual(failure);
    expect(runReview).toHaveBeenCalledTimes(1);
    const args = (runReview.mock.calls[0] as unknown as [{ args: string[] }])[0].args;
    expect(args).toContain(`--model=${fable}`);
    expect(args).not.toContain(`--model=${opus}`);
  });

  it("CANDIDATE-U-BLPKT-012: 委譲 CLI の入口は authorModel 不在・未知・下位 reviewer を拒否し、spawn も request 作成もしない", () => {
    const cases: Array<[string[], string]> = [
      [["--model", fable], "review_author_model_required"],
      [["--review-author-model", "toString", "--model", fable], "review_author_model_unknown"],
      [["--review-author-model", sol, "--model", opus], "reviewer_tier_below_author"],
    ];
    for (const [extra, reason] of cases) {
      const result = delegate(extra);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(reason);
      expect(result.spawns).toBe(0);
      expect(result.made).toBe(false);
    }
  });
});
