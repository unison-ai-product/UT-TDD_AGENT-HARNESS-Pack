import type { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runPrMerge } from "../src/feedback/review-merge-gate.ts";
import { createGhPrMergePorts } from "../src/feedback/review-merge-github.ts";
import { noHoldFacts, noPocFacts, noPolicyFacts } from "./fixtures/merge-ports.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const head = "a".repeat(40);
const otherHead = "b".repeat(40);
const now = "2026-11-18T00:00:00.000Z";
const prView = (headRefOid = head) =>
  JSON.stringify({
    headRefOid,
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    statusCheckRollup: [{ __typename: "CheckRun", name: "harness-check", conclusion: "SUCCESS" }],
  });

interface CapturedCall {
  command: string;
  args: string[];
  options: { timeout?: unknown; env?: Record<string, string | undefined> };
}

function spyExecFileSync(
  respond: (call: CapturedCall, index: number) => string | Buffer | undefined,
  calls: CapturedCall[],
): typeof execFileSync {
  return ((command: string, args: string[], options: CapturedCall["options"]) => {
    const call = { command, args: [...args], options: options ?? {} };
    calls.push(call);
    return respond(call, calls.length - 1);
  }) as typeof execFileSync;
}

function seedReview(root: string): void {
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
      authorFamily: "claude",
      requestedAt: "2026-11-18T00:00:00.000Z",
    }),
    "utf8",
  );
  writeFileSync(
    join(receipts, "receipt.json"),
    JSON.stringify({
      memoryId: "review:465:head:1",
      pr: 465,
      head,
      reviewRevision: "review-r1",
      reviewerFamily: "codex",
      kind: "verdict",
      verdict: "PASS",
      blockingFindings: [],
      at: "2026-11-18T00:00:00.000Z",
    }),
    "utf8",
  );
}

describe("gh command timeout and prompt controls for PR merge ports", () => {
  it("control: valid get observations and merge call reach the injected gh entry", () => {
    const calls: CapturedCall[] = [];
    const exec = spyExecFileSync((call, index) => {
      if (call.args[1] === "view") return prView(index === 0 ? head : otherHead);
      return undefined;
    }, calls);
    const ports = createGhPrMergePorts({ execFileSync: exec });

    const facts = ports.getPullRequest(465);
    ports.mergePullRequest(465, head);

    expect(facts).toMatchObject({
      pr: 465,
      headSha: head,
      evaluatedHeadSha: otherHead,
      checksGreen: true,
    });
    expect(calls.map(({ command, args }) => [command, ...args])).toEqual([
      ["gh", "pr", "view", "465", "--json", "headRefOid,state,statusCheckRollup,isDraft,mergeable"],
      ["gh", "pr", "view", "465", "--json", "headRefOid,state,statusCheckRollup,isDraft,mergeable"],
      ["gh", "pr", "merge", "465", "--merge", "--match-head-commit", head],
    ]);
  });

  it("U-CMDINPUT-018: getPullRequest は二つの観測に90秒timeoutを設定する", () => {
    const calls: CapturedCall[] = [];
    const exec = spyExecFileSync(() => prView(), calls);
    const facts = createGhPrMergePorts({ execFileSync: exec }).getPullRequest(465);

    expect(facts).toMatchObject({ pr: 465, headSha: head, evaluatedHeadSha: head });
    expect(calls).toHaveLength(2);
    expect(calls.map((call) => call.options.timeout)).toEqual([90_000, 90_000]);
  });

  it("U-CMDINPUT-019: getPullRequest は両観測でprompt抑止envを保つ", () => {
    const priorPrompt = process.env.GH_PROMPT_DISABLED;
    const priorSentinel = process.env.UT_TDD_GH_TIMEOUT_SENTINEL;
    process.env.GH_PROMPT_DISABLED = "0";
    process.env.UT_TDD_GH_TIMEOUT_SENTINEL = "kept";
    try {
      const calls: CapturedCall[] = [];
      const exec = spyExecFileSync(() => prView(), calls);
      const facts = createGhPrMergePorts({ execFileSync: exec }).getPullRequest(465);

      expect(facts).toMatchObject({ pr: 465, headSha: head, evaluatedHeadSha: head });
      expect(calls).toHaveLength(2);
      expect(calls.map((call) => call.options.env?.GH_PROMPT_DISABLED)).toEqual(["1", "1"]);
      expect(calls.map((call) => call.options.env?.UT_TDD_GH_TIMEOUT_SENTINEL)).toEqual([
        "kept",
        "kept",
      ]);
    } finally {
      if (priorPrompt === undefined) delete process.env.GH_PROMPT_DISABLED;
      else process.env.GH_PROMPT_DISABLED = priorPrompt;
      if (priorSentinel === undefined) delete process.env.UT_TDD_GH_TIMEOUT_SENTINEL;
      else process.env.UT_TDD_GH_TIMEOUT_SENTINEL = priorSentinel;
    }
  });

  it("U-CMDINPUT-018: mergePullRequest は90秒timeoutを設定する", () => {
    const calls: CapturedCall[] = [];
    const exec = spyExecFileSync(() => undefined, calls);
    createGhPrMergePorts({ execFileSync: exec }).mergePullRequest(465, head);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(["pr", "merge", "465", "--merge", "--match-head-commit", head]);
    expect(calls[0]?.options.timeout).toBe(90_000);
  });

  it("U-CMDINPUT-019: mergePullRequest はprompt抑止envを保つ", () => {
    const priorPrompt = process.env.GH_PROMPT_DISABLED;
    const priorSentinel = process.env.UT_TDD_GH_TIMEOUT_SENTINEL;
    process.env.GH_PROMPT_DISABLED = "0";
    process.env.UT_TDD_GH_TIMEOUT_SENTINEL = "kept";
    try {
      const calls: CapturedCall[] = [];
      const exec = spyExecFileSync(() => undefined, calls);
      createGhPrMergePorts({ execFileSync: exec }).mergePullRequest(465, head);

      expect(calls).toHaveLength(1);
      expect(calls[0]?.args).toEqual([
        "pr",
        "merge",
        "465",
        "--merge",
        "--match-head-commit",
        head,
      ]);
      expect(calls[0]?.options.env?.GH_PROMPT_DISABLED).toBe("1");
      expect(calls[0]?.options.env?.UT_TDD_GH_TIMEOUT_SENTINEL).toBe("kept");
    } finally {
      if (priorPrompt === undefined) delete process.env.GH_PROMPT_DISABLED;
      else process.env.GH_PROMPT_DISABLED = priorPrompt;
      if (priorSentinel === undefined) delete process.env.UT_TDD_GH_TIMEOUT_SENTINEL;
      else process.env.UT_TDD_GH_TIMEOUT_SENTINEL = priorSentinel;
    }
  });

  it("U-CMDINPUT-022: PR read ETIMEDOUT はmerge前にfail-closeする", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-gh-timeout-read-"));
    try {
      const calls: CapturedCall[] = [];
      const exec = spyExecFileSync(() => {
        throw Object.assign(new Error("gh read timed out"), {
          code: "ETIMEDOUT",
          stdout: Buffer.from(prView()),
        });
      }, calls);
      const result = runPrMerge({
        repoRoot: root,
        pr: 465,
        now: () => now,
        ports: {
          ...createGhPrMergePorts({ execFileSync: exec }),
          readHoldFacts: noHoldFacts,
          readPolicyFacts: noPolicyFacts,
          readPocAdmissionFacts: noPocFacts,
          checkBaselineConflict: () => null,
        },
      });

      expect(result.ok).toBe(false);
      expect(result.reason).toContain("gh_fetch_failed");
      expect(calls).toHaveLength(1);
      expect(calls[0]?.args[1]).toBe("view");
      expect(calls.some((call) => call.args[1] === "merge")).toBe(false);
    } finally {
      removeTestTree(root);
    }
  });

  it("U-CMDINPUT-023: merge mutation ETIMEDOUT は一度だけ呼びmerge_failedを返す", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-gh-timeout-merge-"));
    try {
      seedReview(root);
      const calls: CapturedCall[] = [];
      const exec = spyExecFileSync((call) => {
        if (call.args[1] === "view") {
          return call.args.includes("state,mergeCommit")
            ? JSON.stringify({ state: "OPEN", mergeCommit: null })
            : prView();
        }
        throw Object.assign(new Error("gh merge timed out"), {
          code: "ETIMEDOUT",
          stdout: Buffer.from("Successfully merged PR #465\n"),
        });
      }, calls);
      const result = runPrMerge({
        repoRoot: root,
        pr: 465,
        now: () => now,
        ports: {
          ...createGhPrMergePorts({ execFileSync: exec }),
          readAdmission: () => ({ author: "alice", admitter: "bob" }),
          readHoldFacts: noHoldFacts,
          readPolicyFacts: noPolicyFacts,
          readPocAdmissionFacts: noPocFacts,
          checkBaselineConflict: () => null,
        },
      });

      expect(result.ok).toBe(false);
      expect(result.decision).toBe("merge_failed");
      expect(result.reason).toMatch(/^gh_merge_failed:/);
      expect(
        calls.filter(
          (call) =>
            call.args[1] === "view" &&
            call.args.includes("headRefOid,state,statusCheckRollup,isDraft,mergeable"),
        ),
      ).toHaveLength(2);
      expect(calls.filter((call) => call.args[1] === "merge")).toHaveLength(1);
      expect(calls.filter(({ args }) => args.includes("state,mergeCommit"))).toHaveLength(1);
      expect(result.reason).toContain("OPEN");
    } finally {
      removeTestTree(root);
    }
  });
});

const mergeCommit = "c".repeat(40);

function runReconciliationCase({
  mutationError = Object.assign(new Error("merge process timed out"), {
    code: "ETIMEDOUT",
    stdout: Buffer.from("Successfully merged PR #465\n"),
  }),
  review = { state: "MERGED", mergeCommit: { oid: mergeCommit } },
  commit = { sha: mergeCommit, parents: [{ sha: otherHead }, { sha: head }] },
  checkTarget = false,
}: {
  mutationError?: Error | null;
  review?: unknown;
  commit?: unknown;
  checkTarget?: boolean;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-gh-reconcile-"));
  try {
    seedReview(root);
    const calls: CapturedCall[] = [];
    const read = (value: unknown) => {
      if (value instanceof Error) throw value;
      return JSON.stringify(value);
    };
    const exec = spyExecFileSync((call) => {
      const { command, args } = call;
      if (command !== "gh") throw new Error(`unexpected command ${command}`);
      if (args[0] === "pr" && args[1] === "merge") {
        if (mutationError) throw mutationError;
        return undefined;
      }
      if (args[0] === "pr" && args[1] === "view") {
        if (args.includes("headRefOid,state,statusCheckRollup,isDraft,mergeable")) return prView();
        if (args.includes("state,mergeCommit")) {
          if (checkTarget) {
            const mutation = calls.find(({ args }) => args[0] === "pr" && args[1] === "merge");
            const repository = ({ args, options }: CapturedCall) => {
              const index = args.findIndex((arg) => arg === "--repo" || arg === "-R");
              return index === -1 ? options.env?.GH_REPO : args[index + 1];
            };
            if (
              !mutation ||
              args[2] !== mutation.args[2] ||
              repository(call) !== repository(mutation)
            ) {
              return read({ state: "MERGED", mergeCommit: { oid: mergeCommit } });
            }
          }
          return read(review);
        }
      }
      if (args[0] === "api" && args.some((arg) => arg.endsWith(`/git/commits/${mergeCommit}`))) {
        return read(commit);
      }
      throw new Error(`unexpected gh arguments: ${args.join(" ")}`);
    }, calls);
    const result = runPrMerge({
      repoRoot: root,
      pr: 465,
      now: () => now,
      ports: {
        ...createGhPrMergePorts({ execFileSync: exec }),
        readAdmission: () => ({ author: "alice", admitter: "bob" }),
        readHoldFacts: noHoldFacts,
        readPolicyFacts: noPolicyFacts,
        readPocAdmissionFacts: noPocFacts,
        checkBaselineConflict: () => null,
      },
    });
    const receipts = result.receiptPath
      ? readFileSync(result.receiptPath, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
    return {
      result,
      receipts,
      mutations: calls.filter(({ args }) => args[0] === "pr" && args[1] === "merge"),
      observations: calls.filter(
        ({ args }) => args[0] === "pr" && args[1] === "view" && args.includes("state,mergeCommit"),
      ),
      parentReads: calls.filter(
        ({ args }) => args[0] === "api" && args.some((arg) => arg.includes("/git/commits/")),
      ),
    };
  } finally {
    removeTestTree(root);
  }
}

describe("reconciliation after an ambiguous GitHub merge result", () => {
  describe("U-MRGRECON-001: approved direct-parent merge succeeds after timeout", () => {
    it("a timed-out merge with the approved direct parent succeeds", () => {
      const { result, receipts, mutations, observations, parentReads } = runReconciliationCase();
      expect(mutations).toHaveLength(1);
      expect(observations).toHaveLength(1);
      expect(parentReads).toHaveLength(1);
      expect(
        [...observations, ...parentReads].map(({ options }) => [
          options.timeout,
          options.env?.GH_PROMPT_DISABLED,
        ]),
      ).toEqual([
        [90_000, "1"],
        [90_000, "1"],
      ]);
      expect(result).toMatchObject({
        ok: true,
        decision: "merge",
        reason: "merge_reconciled_after_gh_timeout",
      });
      expect(receipts).toHaveLength(2);
      expect(receipts[1]).toMatchObject({
        receiptKind: "merge_result",
        decision: "merge",
        reason: "merge_reconciled_after_gh_timeout",
        headSha: head,
        verdict: "PASS",
        authorizedEntry: expect.any(Object),
      });
    });
  });

  describe("U-MRGRECON-002: timed-out merge followed by non-merged state stays failed", () => {
    for (const state of ["OPEN", "CLOSED"]) {
      it(`a timed-out merge followed by ${state} stays failed`, () => {
        const { result, mutations, observations, parentReads } = runReconciliationCase({
          review: { state, mergeCommit: null },
        });
        expect(mutations).toHaveLength(1);
        expect(observations).toHaveLength(1);
        expect(parentReads).toHaveLength(0);
        expect(result).toMatchObject({ ok: false, decision: "merge_failed" });
        expect(result.reason).toMatch(/^gh_merge_failed:.*merge process timed out/);
        expect(result.reason).toContain(state);
      });
    }
  });

  describe("U-MRGRECON-003: reports both merge and reconciliation failures", () => {
    for (const read of ["review", "commit"] as const) {
      it(`reports both failures when reading the ${read}`, () => {
        const lookupError = new Error(`${read} lookup failed`);
        const { result, receipts, mutations, observations } = runReconciliationCase({
          [read]: lookupError,
        });
        expect(mutations).toHaveLength(1);
        expect(observations).toHaveLength(1);
        expect(result).toMatchObject({ ok: false, decision: "merge_failed" });
        expect(result.reason).toMatch(/^gh_merge_failed:.*merge process timed out/);
        expect(result.reason).toContain(lookupError.message);
        expect(receipts[1]).toMatchObject({
          receiptKind: "merge_result",
          decision: "merge_failed",
          reason: result.reason,
        });
      });
    }
  });

  describe("U-MRGRECON-004: refuses invalid merge commit identity or parent", () => {
    for (const [label, input] of [
      ["missing commit", { review: { state: "MERGED", mergeCommit: null } }],
      ["invalid commit", { review: { state: "MERGED", mergeCommit: { oid: "not-an-oid" } } }],
      ["wrong commit response", { commit: { sha: otherHead, parents: [{ sha: head }] } }],
      ["wrong direct parent", { commit: { sha: mergeCommit, parents: [{ sha: otherHead }] } }],
    ] as const) {
      it(`refuses reconciliation with ${label}`, () => {
        const { result, mutations, observations } = runReconciliationCase(input);
        expect(mutations).toHaveLength(1);
        expect(observations).toHaveLength(1);
        expect(result).toMatchObject({ ok: false, decision: "merge_failed" });
        expect(result.reason).toMatch(/^gh_merge_failed:.*merge process timed out/);
        expect(result.reason).not.toBe("gh_merge_failed:merge process timed out");
      });
    }
  });

  describe("U-MRGRECON-005: reconciles non-timeout subprocess failure only", () => {
    it("reconciles a non-timeout subprocess error", () => {
      const mutationError = Object.assign(new Error("merge subprocess exited"), { status: 1 });
      const { result, receipts, mutations, observations } = runReconciliationCase({
        mutationError,
      });
      expect(mutations).toHaveLength(1);
      expect(observations).toHaveLength(1);
      expect(result).toMatchObject({
        ok: true,
        decision: "merge",
        reason: "merge_reconciled_after_gh_failure",
      });
      expect(receipts[1]).toMatchObject({
        decision: "merge",
        reason: "merge_reconciled_after_gh_failure",
      });
    });

    it("ordinary successful merge requires no reconciliation", () => {
      const { result, mutations, observations, parentReads } = runReconciliationCase({
        mutationError: null,
      });
      expect(mutations).toHaveLength(1);
      expect(observations).toHaveLength(0);
      expect(parentReads).toHaveLength(0);
      expect(result).toMatchObject({ ok: true, decision: "merge", reason: "merge_ready" });
    });
  });

  describe("U-MRGRECON-007: reconciliation uses the requested repository and PR", () => {
    it("uses the original PR number and repository", () => {
      const { result, mutations, observations, parentReads } = runReconciliationCase({
        checkTarget: true,
        review: { state: "OPEN", mergeCommit: null },
      });
      expect(mutations).toHaveLength(1);
      expect(observations).toHaveLength(1);
      expect(parentReads).toHaveLength(0);
      expect(result).toMatchObject({ ok: false, decision: "merge_failed" });
      expect(result.reason).toContain("OPEN");
    });
  });
});
