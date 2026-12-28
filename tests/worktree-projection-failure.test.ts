import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runPrMerge } from "../src/feedback/review-merge-gate.ts";
import { analyzeWorktreeTopology, type WorktreeFact } from "../src/runtime/worktree-topology.ts";
import { openHarnessDb } from "../src/state-db/index.ts";
import { rebuildHarnessDb } from "../src/state-db/projection-writer.ts";
import { noHoldFacts, noPocFacts, noPolicyFacts } from "./fixtures/merge-ports.ts";

const head = "a".repeat(40);
const now = "2026-08-07T01:00:00.000Z";

const ports = {
  getPullRequest: () => ({
    pr: 465,
    headSha: head,
    evaluatedHeadSha: head,
    state: "OPEN" as const,
    checksGreen: true,
    isDraft: false,
    mergeable: "MERGEABLE" as const,
  }),
  mergePullRequest: () => undefined,
  getPullRequestChanges: () => [],
  checkBaselineConflict: () => null,
  readHoldFacts: noHoldFacts,
  readPolicyFacts: noPolicyFacts,
  readPocAdmissionFacts: noPocFacts,
  readAdmission: () => ({ author: "alice", admitter: "bob" }),
};

function writeRequest(root: string): void {
  const dir = join(root, ".ut-tdd", "review", "requests");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "request.json"),
    JSON.stringify({
      memoryId: "review:465:head:1",
      pr: 465,
      exactHead: head,
      reviewRevision: "review-r1",
      authorFamily: "claude",
      requestedAt: "2026-08-07T00:30:00.000Z",
    }),
  );
}

function writeReceipt(root: string): void {
  const dir = join(root, ".ut-tdd", "review", "receipts");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "receipt.json"),
    JSON.stringify({
      memoryId: "review:465:head:1",
      pr: 465,
      head,
      reviewRevision: "review-r1",
      reviewerFamily: "codex",
      kind: "verdict",
      verdict: "PASS",
      blockingFindings: [],
      at: "2026-08-07T00:45:00.000Z",
    }),
  );
}

function git(cwd: string, args: string[]): void {
  execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore", windowsHide: true });
}

function withRepository(run: (repository: string, parent: string) => void): void {
  const parent = mkdtempSync(join(tmpdir(), "ut-tdd-recpl-wt-"));
  const repository = join(parent, "main");
  try {
    mkdirSync(repository);
    writeFileSync(join(repository, "README.md"), "fixture\n");
    git(repository, ["init", "-q"]);
    git(repository, ["config", "user.email", "fixture@example.test"]);
    git(repository, ["config", "user.name", "fixture"]);
    git(repository, ["add", "README.md"]);
    git(repository, ["commit", "-q", "-m", "fixture"]);
    run(repository, parent);
  } finally {
    try {
      git(repository, ["worktree", "prune"]);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  }
}

describe("worktree receipt visibility (AC-037 a)", () => {
  it("CANDIDATE-U-RECPL-008: a receipt only in a registered candidate worktree is visible from main", () => {
    withRepository((repository, parent) => {
      const candidate = join(parent, "candidate");
      git(repository, ["worktree", "add", "--detach", candidate, "HEAD"]);
      writeRequest(repository);
      writeReceipt(candidate);
      const result = runPrMerge({ repoRoot: repository, pr: 465, now: () => now, ports });
      expect(result).toMatchObject({ ok: true, decision: "merge", verdict: "PASS" });
    });
  });

  it("CANDIDATE-U-RECPL-009: a receipt only in an unregistered directory is invisible and denies", () => {
    withRepository((repository, parent) => {
      const stray = join(parent, "stray");
      mkdirSync(stray);
      writeRequest(repository);
      writeReceipt(stray);
      const result = runPrMerge({ repoRoot: repository, pr: 465, now: () => now, ports });
      expect(result).toMatchObject({ ok: false, decision: "deny" });
      expect(result.reason).toContain("pending_request_for_head");
    });
  });
});

describe("worktree retire refusal (AC-037 b)", () => {
  const base: WorktreeFact = {
    worktreePathKey: "/repo",
    adminPathKey: "/repo/.git",
    headOid: "1".repeat(40),
    isMain: true,
    directoryObserved: true,
    worktreeToAdminOk: true,
    adminToWorktreeOk: true,
    dirty: false,
    mergedIntoMain: false,
    branch: "main",
  } as WorktreeFact;
  const fact = (overrides: Partial<WorktreeFact>): WorktreeFact =>
    ({
      ...base,
      worktreePathKey: "/repo-wt",
      adminPathKey: "/repo/.git/worktrees/wt",
      isMain: false,
      branch: "feat/x",
      ...overrides,
    }) as WorktreeFact;
  const analyze = (candidate: WorktreeFact) =>
    analyzeWorktreeTopology({
      facts: [base, candidate],
      adminEntries: [{ adminPathKey: candidate.adminPathKey, registered: true }],
    });

  it("CANDIDATE-U-RECPL-010: unmerged, dirty, and unretained detached worktrees are never retirable", () => {
    const unmerged = analyze(fact({ mergedIntoMain: false }));
    expect(unmerged.retirable).toEqual([]);
    expect(unmerged.counts).toMatchObject({ active: 1 });
    const dirty = analyze(fact({ dirty: true, mergedIntoMain: true }));
    expect(dirty.retirable).toEqual([]);
    expect(dirty.counts).toMatchObject({ dirty: 1 });
    const detached = analyze(fact({ branch: undefined, mergedIntoMain: true }));
    expect(detached.retirable).toEqual([]);
    expect(detached.counts).toMatchObject({ detached: 1 });
    expect(analyze(fact({ mergedIntoMain: true })).retirable).toEqual(["/repo-wt"]);
  });
});

describe("projection writer input absence (AC-037 c)", () => {
  const empty = { nodes: [], edges: [], verificationProfiles: [], findings: [] };
  const exportsEmpty = {
    document_export_runs: [],
    document_export_datasets: [],
    document_export_artifacts: [],
    findings: [],
    actionsTaken: [],
    ok: true,
  };
  function rebuild(root: string) {
    const db = openHarnessDb(":memory:", { repoRoot: root });
    try {
      return rebuildHarnessDb({
        repoRoot: root,
        db,
        relationGraph: empty,
        documentExports: exportsEmpty,
        skipTokenTelemetry: true,
      });
    } finally {
      db.close();
    }
  }

  it("CANDIDATE-U-RECPL-011: missing inputs are never an empty success", () => {
    const parent = mkdtempSync(join(tmpdir(), "ut-tdd-recpl-proj-"));
    try {
      const missing = rebuild(join(parent, "does-not-exist"));
      expect(missing.ok).toBe(false);
      expect(missing.findings).toContain("projection_repo_root_missing");
      const bare = join(parent, "bare");
      mkdirSync(bare);
      const absent = rebuild(bare);
      expect(absent.ok).toBe(false);
      expect(absent.findings).toContain("projection_inputs_absent");
      const pack = join(parent, "pack");
      mkdirSync(join(pack, "skills"), { recursive: true });
      expect(rebuild(pack).ok).toBe(true);
      // #2237: 新配置だけを持つ入力 (dev/・product/) を入力なしと誤判定しない。
      for (const layout of ["dev", "product"]) {
        const moved = join(parent, `moved-${layout}`);
        mkdirSync(join(moved, layout), { recursive: true });
        expect(rebuild(moved).ok).toBe(true);
      }
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
