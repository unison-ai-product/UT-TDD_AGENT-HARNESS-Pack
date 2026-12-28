import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import { registerDelegationCommands } from "../src/cli/delegation.ts";
import { runPrMerge } from "../src/feedback/review-merge-gate.ts";
import type { GhPrMergePorts } from "../src/feedback/review-merge-github.ts";
import type { PolicyGuardConfig } from "../src/github/policy-guard.ts";
import {
  extractPolicyJudgement,
  parsePolicyIds,
  policyDigest,
} from "../src/github/policy-guard-review.ts";
import { noPocFacts } from "./fixtures/merge-ports.ts";
import { removeTestTree } from "./support/temp-tree.ts";

/**
 * Harness Policy Guard 段 B の実経路 (issue #2556)。L7 §4: CANDIDATE-U-HPG-011〜013 (provider へ渡る task) と
 * merge gate の fail-close の配線。
 */
const DEFAULT: PolicyGuardConfig = {
  policyPath: "docs/governance/harness-policy.md",
  idPrefix: "HP",
};
const POLICY_TEXT = [
  "# Harness Policy",
  "### HP-001 AI 自律性の向上",
  "人の操作を足さない。",
  "### HP-002 品質保証の維持",
  "### HP-008 ポリシーの保護",
].join("\n");
const IDS = parsePolicyIds(POLICY_TEXT, DEFAULT);
const SPEC_2474 = "承認専用の GitHub アカウントを新設し、その approve を merge の必須条件にする。";

/** 実際の request 生成の経路 (delegation の dry-run) が provider へ渡す task (stdin) を取る。 */
// reviewer は author と別 family でなければ admission で拒否される (reviewerAdmissionDenial)。
// provider=claude の reviewer には author family=codex と codex の author model を組み合わせる。
async function launchTask(repo: string, head: string): Promise<string> {
  const program = new Command();
  registerDelegationCommands(program, {
    gitHead: () => head,
    resolveTaskText: (opts) => opts.task ?? null,
    runSessionStartSideEffects: () => {},
    taskFileOptionDescription: "read task text from file",
    writeHandoverWarnings: () => {},
  });
  let output = "";
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(repo);
  const write = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    output += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    await program.parseAsync([
      "node",
      "ut-tdd",
      "claude",
      "--role",
      "blind-reviewer",
      "--task",
      "review task",
      "--review-pr",
      "7",
      "--review-author-model",
      "gpt-6-luna",
      "--review-head",
      head,
      "--review-revision",
      "policy-review-1",
      "--review-author-family",
      "codex",
    ]);
  } finally {
    process.stdout.write = write;
    cwd.mockRestore();
  }
  if (output.trim() === "")
    throw new Error("dry-run が plan を出力しなかった (admission で拒否された疑い)");
  return JSON.parse(output).stdin as string;
}

/** 開発元の checkout の印 (`isHarnessSourceCheckout`)。無い repo は導入先として扱う。 */
const SOURCE_PACKAGE = JSON.stringify({ utTdd: { artifactProfile: "source" } });

function gitRepo(
  prFiles: Record<string, string>,
  packageJson: string | null = SOURCE_PACKAGE,
): { repo: string; head: string } {
  const repo = mkdtempSync(join(tmpdir(), "ut-hpg-b-repo-"));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      {
        encoding: "utf8",
      },
    ).trim();
  git("init", "-q");
  mkdirSync(join(repo, "docs", "governance"), { recursive: true });
  writeFileSync(join(repo, DEFAULT.policyPath), POLICY_TEXT);
  if (packageJson !== null) writeFileSync(join(repo, "package.json"), packageJson);
  git("add", ".");
  git("commit", "-q", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  for (const [path, text] of Object.entries(prFiles)) {
    mkdirSync(join(repo, path, ".."), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git("add", ".");
  git("commit", "-q", "-m", "pr");
  return { repo, head: git("rev-parse", "HEAD") };
}

describe("request の実経路 (CANDIDATE-U-HPG-011〜013、provider へ渡る task)", () => {
  it("CANDIDATE-U-HPG-011/012/013: 対象の PR の task に digest・ポリシー本文・変更本文・判定の指示が入る", async () => {
    const { repo, head } = gitRepo({
      "docs/design/harness/L6-function-design/harness-policy-guard.md": SPEC_2474,
    });
    try {
      const task = await launchTask(repo, head);
      expect(task).toContain(policyDigest(POLICY_TEXT));
      expect(task).toContain("人の操作を足さない。");
      expect(task).toContain(SPEC_2474);
      expect(task).toContain("最初に、この変更が `HP-` の不変条件に抵触するかを判定し");
      expect(task).toContain("そこで review を終えること");
      expect(task).toMatch(/^ {4}POLICY: VIOLATION HP-001$/mu);
      // 節は task の本体と verdict 契約の間に入り、行頭の判定行としては現れない。
      expect(extractPolicyJudgement(task, DEFAULT, IDS)).toEqual({
        ok: false,
        reasons: ["policy_judgement_absent"],
      });
    } finally {
      removeTestTree(repo);
    }
  });

  it("CANDIDATE-U-HPG-013: 対象外の PR の task には節が入らない", async () => {
    const { repo, head } = gitRepo({ "src/a.ts": "export {};\n" });
    try {
      const task = await launchTask(repo, head);
      expect(task).not.toContain(policyDigest(POLICY_TEXT));
      expect(task).not.toContain("ポリシー判定 (最初に行うこと)");
      expect(task).toContain("review task");
    } finally {
      removeTestTree(repo);
    }
  });

  it("CANDIDATE-U-HPG-058: 導入先の PR の task には節が入らず、案内も出さない", async () => {
    const { repo, head } = gitRepo({ "AGENTS.md": "# 導入先の指示\n" }, null);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      const task = await launchTask(repo, head);
      expect(task).not.toContain("ポリシー判定 (最初に行うこと)");
      expect(task).toContain("review task");
      expect(stderr.mock.calls.flat().join("")).not.toContain("harness-policy");
    } finally {
      stderr.mockRestore();
      removeTestTree(repo);
    }
  });

  it("通常の設計文書は対象外、guard自身のL6文書は対象", async () => {
    const ordinary = gitRepo({ "docs/design/ordinary.md": SPEC_2474 });
    const guard = gitRepo({
      "docs/design/harness/L6-function-design/harness-policy-guard.md": SPEC_2474,
    });
    try {
      const ordinaryTask = await launchTask(ordinary.repo, ordinary.head);
      const guardTask = await launchTask(guard.repo, guard.head);
      expect(ordinaryTask).not.toContain(policyDigest(POLICY_TEXT));
      expect(guardTask).toContain(policyDigest(POLICY_TEXT));
      expect(guardTask).toContain(SPEC_2474);
    } finally {
      removeTestTree(ordinary.repo);
      removeTestTree(guard.repo);
    }
  });
});

describe("merge gate の配線は fail-close (L6 §7)", () => {
  const MERGE_HEAD = "e".repeat(40);
  const NOW = "2026-12-14T01:00:00.000Z";
  function mergeRun(
    readPolicyFacts: GhPrMergePorts["readPolicyFacts"] | undefined,
    packageJson: string | null = SOURCE_PACKAGE,
  ): {
    ok: boolean;
    reason: string;
    merges: number;
  } {
    const root = mkdtempSync(join(tmpdir(), "ut-hpg-b-merge-"));
    if (packageJson !== null) writeFileSync(join(root, "package.json"), packageJson);
    execFileSync("git", ["-C", root, "init", "-q"], {
      encoding: "utf8",
      stdio: "ignore",
      windowsHide: true,
    });
    let merges = 0;
    try {
      const requests = join(root, ".ut-tdd", "review", "requests");
      const receipts = join(root, ".ut-tdd", "review", "receipts");
      mkdirSync(requests, { recursive: true });
      mkdirSync(receipts, { recursive: true });
      writeFileSync(
        join(requests, "request.json"),
        JSON.stringify({
          memoryId: "review:7:head:1",
          pr: 7,
          exactHead: MERGE_HEAD,
          reviewRevision: "review-r1",
          authorFamily: "claude",
          requestedAt: "2026-12-14T00:30:00.000Z",
        }),
      );
      writeFileSync(
        join(receipts, "receipt.json"),
        JSON.stringify({
          memoryId: "review:7:head:1",
          pr: 7,
          head: MERGE_HEAD,
          reviewRevision: "review-r1",
          reviewerFamily: "codex",
          kind: "verdict",
          verdict: "PASS",
          blockingFindings: [],
          at: "2026-12-14T00:45:00.000Z",
        }),
      );
      const result = runPrMerge({
        repoRoot: root,
        pr: 7,
        now: () => NOW,
        ports: {
          readAdmission: () => ({ author: "alice", admitter: "bob" }),
          readHoldFacts: () => ({ prLabels: [], issues: [], unreadable: [], labelsReadable: true }),
          readPolicyFacts: readPolicyFacts as GhPrMergePorts["readPolicyFacts"],
          readPocAdmissionFacts: noPocFacts,
          getPullRequestChanges: () => [],
          getPullRequest: () => ({
            pr: 7,
            headSha: MERGE_HEAD,
            evaluatedHeadSha: MERGE_HEAD,
            state: "OPEN",
            checksGreen: true,
            isDraft: false,
            mergeable: "MERGEABLE",
          }),
          mergePullRequest: () => {
            merges += 1;
          },
          checkBaselineConflict: () => null,
        },
      });
      return { ok: result.ok, reason: result.reason, merges };
    } finally {
      removeTestTree(root);
    }
  }

  it("readPolicyFacts が無い注入は拒否する (fail-open にしない)", () => {
    const result = mergeRun(undefined);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("policy_gate_input_failed");
    expect(result.merges).toBe(0);
  });

  it("事実を読めない (例外) ときは拒否する", () => {
    const result = mergeRun(() => {
      throw new Error("gh failed");
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("policy_gate_input_failed");
    expect(result.merges).toBe(0);
  });

  it("対象の PR で custody 記録が無ければ、status が success でも merge しない", () => {
    const result = mergeRun(() => ({
      changedPaths: ["docs/design/harness/L6-function-design/harness-policy-guard.md"],
      statuses: [{ sha: MERGE_HEAD, context: "harness-policy", state: "success" }],
    }));
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("policy_");
    expect(result.merges).toBe(0);
  });

  it.each([
    ["package.json が無い", null],
    ["印の無い package.json", JSON.stringify({ name: "consumer-app" })],
    ["配布物の印", JSON.stringify({ utTdd: { artifactProfile: "consumer" } })],
  ])("CANDIDATE-U-HPG-058: 導入先 (%s) の統制 path の PR は policy を要求しない", (_name, pkg) => {
    for (const path of ["AGENTS.md", "CLAUDE.md", ".claude/CLAUDE.md", "docs/governance/a.md"]) {
      const result = mergeRun(() => ({ changedPaths: [path], statuses: [] }), pkg);
      expect(result).toMatchObject({ ok: true, reason: "merge_ready", merges: 1 });
    }
  });

  it("CANDIDATE-U-HPG-058: 開発元は policy 文書を読めなければ従来どおり拒否する", () => {
    const result = mergeRun(() => ({ changedPaths: ["AGENTS.md"], statuses: [] }));
    expect(result.reason).toContain("policy_gate_input_failed");
    expect(result.merges).toBe(0);
  });

  it("対象外の PR は policy を要求せず merge できる", () => {
    const result = mergeRun(() => ({ changedPaths: ["src/a.ts"], statuses: [] }));
    expect(result.reason).toBe("merge_ready");
    expect(result.merges).toBe(1);
  });
});
