import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { canonicalProjectIdentityBytes } from "../src/kernel/project-identity.ts";
import type { MemoryWriteInput } from "../src/memory/index.ts";
import {
  matchProgressStatement,
  type ProgressStatementInput,
} from "../src/memory/progress-statement.ts";
import { loadMemoryCorpus, queryMemoryEntries, writeMemory } from "../src/memory/service.ts";
import { gitTextTrimmed as git } from "./support/git.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// CANDIDATE-U-MEMPROG-001〜008 (docs/test-design/harness/L7-memory-progress-statement-test-design.md)。
// L7 は docs PR #2543 で宣言される。本 PR では L7 を複製せず、ID だけを引用する。

const judge = vi.hoisted(() => ({ throwNext: false }));

vi.mock("../src/memory/progress-statement.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/memory/progress-statement.ts")>();
  return {
    ...actual,
    matchProgressStatement: (input: ProgressStatementInput) => {
      if (judge.throwNext) throw new Error("judge failure");
      return actual.matchProgressStatement(input);
    },
  };
});

function tempRepo(): string {
  return mkdtempSync(join(tmpdir(), "ut-tdd-memprog-"));
}

function memoryFiles(repo: string): string[] {
  try {
    return readdirSync(join(repo, ".ut-tdd", "memory"));
  } catch {
    return [];
  }
}

function rejectionOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return String(error);
  }
  return "";
}

const feedback = (title: string, body: string): MemoryWriteInput => ({
  kind: "feedback",
  title,
  body,
  now: "2026-12-11T00:00:00.000Z",
});

const RECEIPT_BODY = [
  "PR #2543 exact HEAD 0123456789abcdef0123456789abcdef01234567 のcanonical review receipt。",
  "verdict=PASS blocking=0",
  "r1 PASS: verdict=PASS",
  "receiptDigest=sha256:0000",
].join("\n");

describe("memory progress statement (CANDIDATE-U-MEMPROG-001〜008)", () => {
  // CANDIDATE-U-MEMPROG-001 (正例: 拒否)
  it.each([
    ["state-phrase", "Green に着手しました"],
    ["state-label", "状態: push 成功"],
    ["wip-marker", "WIP: oracle 追記中"],
    ["ref-status-head", "#1918 merged"],
    ["round-verdict-head", "r1 FLAG: control comment"],
    ["date-status-head", "2026-12-10 時点で残り 3 件"],
  ])("CANDIDATE-U-MEMPROG-001: rejects %s with reason and line", (rule, body) => {
    const repo = tempRepo();
    try {
      const message = rejectionOf(() =>
        writeMemory({ repoRoot: repo, input: feedback("progress", body) }),
      );
      expect(message).toContain("memory_progress_statement");
      expect(message).toContain(`rule: ${rule}`);
      expect(message).toContain("line: 1");
      expect(memoryFiles(repo)).toEqual([]);
    } finally {
      removeTestTree(repo);
    }
  });

  // CANDIDATE-U-MEMPROG-002 (負例: 通る)
  it("CANDIDATE-U-MEMPROG-002: accepts quoted progress-like lessons that are not progress statements", () => {
    const repo = tempRepo();
    try {
      const bodies = [
        "#2014 では UTV4-AC-077 のバックリンクが外にあり Opus r1 FLAG になった",
        "#1240 (r1 FLAG -> #1244 merged -> r2 PASS denied)",
        "新しい PR は出さない (WIP 上限)",
        "Claude Code は作業中 30 分単位で巡回する",
        "PO 指示 2026-09-17 に従う",
        "根拠は Issue #2475 を参照",
      ];
      bodies.forEach((body, index) => {
        const entry = writeMemory({ repoRoot: repo, input: feedback(`lesson ${index}`, body) });
        expect(entry.body).toBe(body);
      });
      expect(memoryFiles(repo)).toHaveLength(bodies.length);
    } finally {
      removeTestTree(repo);
    }
  });

  // CANDIDATE-U-MEMPROG-003 (免除)
  it("CANDIDATE-U-MEMPROG-003: exempts only writer review-receipt from the progress judgement", () => {
    const repo = tempRepo();
    try {
      const receiptInput = {
        ...feedback("PR #2543 canonical review receipt", RECEIPT_BODY),
        tags: [],
      };
      const exempt = writeMemory({
        repoRoot: repo,
        input: { ...receiptInput, writer: "review-receipt" } as MemoryWriteInput,
      });
      expect(exempt.body).toContain("verdict=PASS");

      const message = rejectionOf(() =>
        writeMemory({ repoRoot: repo, input: feedback("omitted writer", RECEIPT_BODY) }),
      );
      expect(message).toContain("memory_progress_statement");

      const cliRepo = createReceiptRepo();
      const cli = runMemoryAdd(cliRepo, [
        "--kind",
        "feedback",
        "--title",
        "cli writer",
        "--body",
        RECEIPT_BODY,
        "--writer",
        "review-receipt",
      ]);
      expect(cli.status).not.toBe(0);
      expect(cli.stdout).not.toContain("memory: wrote");
      expect(memoryFiles(cliRepo)).toEqual([]);
      removeTestTree(cliRepo);

      const withSecret = rejectionOf(() =>
        writeMemory({
          repoRoot: repo,
          input: {
            ...feedback("receipt with secret", `${RECEIPT_BODY}\nsk-${"a".repeat(20)}`),
            writer: "review-receipt",
          } as MemoryWriteInput,
        }),
      );
      expect(withSecret).toMatch(/secret-like/);

      const withRawLog = rejectionOf(() =>
        writeMemory({
          repoRoot: repo,
          input: {
            ...feedback(
              "receipt with raw log",
              `${RECEIPT_BODY}\n    at runSuite (src/memory/service.ts:210:14)`,
            ),
            writer: "review-receipt",
          } as MemoryWriteInput,
        }),
      );
      expect(withRawLog).toMatch(/raw log/);
    } finally {
      removeTestTree(repo);
    }
  });

  // CANDIDATE-U-MEMPROG-004 (境界: 行頭固定)
  it("CANDIDATE-U-MEMPROG-004: anchors head rules after preprocessing and only the title counts as line 0", () => {
    const repo = tempRepo();
    try {
      const accepted = ["#478/#492 closed、計 72 comment", "prmerged", "#12 mergedx"];
      accepted.forEach((body, index) => {
        expect(writeMemory({ repoRoot: repo, input: feedback(`ok ${index}`, body) }).body).toBe(
          body,
        );
      });

      const rejected: Array<[string, string]> = [
        ["- **#1918 merged**", "ref-status-head"],
        ["> PR 1863 and 1861 merged", "ref-status-head"],
        ["Issue #99 は closed になった", "ref-status-head"],
      ];
      rejected.forEach(([body, rule], index) => {
        const message = rejectionOf(() =>
          writeMemory({ repoRoot: repo, input: feedback(`ng ${index}`, body) }),
        );
        expect(message).toContain(`rule: ${rule}`);
      });

      const titleMessage = rejectionOf(() =>
        writeMemory({ repoRoot: repo, input: feedback("PR #609 closed: 教訓", "背景を書く") }),
      );
      expect(titleMessage).toContain("rule: ref-status-head");
      expect(titleMessage).toContain("line: 0");
      expect(matchProgressStatement({ title: "PR #609 closed: x", body: "y" })).toEqual({
        rule: "ref-status-head",
        line: 0,
      });
    } finally {
      removeTestTree(repo);
    }
  });

  // CANDIDATE-U-MEMPROG-005 (kind)
  it("CANDIDATE-U-MEMPROG-005: applies to feedback, user and reference but not project", () => {
    const repo = tempRepo();
    try {
      const body = "Green に着手しました";
      for (const kind of ["feedback", "user", "reference"] as const) {
        const message = rejectionOf(() =>
          writeMemory({ repoRoot: repo, input: { kind, title: `kind ${kind}`, body } }),
        );
        expect(message, kind).toContain("memory_progress_statement");
      }
      const project = writeMemory({
        repoRoot: repo,
        input: { kind: "project", title: "kind project", body },
      });
      expect(project.kind).toBe("project");

      const unknown = rejectionOf(() =>
        writeMemory({ repoRoot: repo, input: { kind: "bogus" as never, title: "x", body } }),
      );
      expect(unknown).toContain("unknown memory kind");
      expect(unknown).not.toContain("memory_progress_statement");
    } finally {
      removeTestTree(repo);
    }
  });

  // CANDIDATE-U-MEMPROG-006 (順序と冪等)
  it("CANDIDATE-U-MEMPROG-006: runs after isSameEntry, secret and raw log checks", () => {
    const repo = tempRepo();
    try {
      const clean = feedback("ordering", "PR #2492 を参照する。");
      const first = writeMemory({ repoRoot: repo, input: clean });
      const onDisk = join(repo, first.source_path);
      writeFileSync(
        onDisk,
        readFileSync(onDisk, "utf8").replace("PR #2492 を参照する。", "Green に着手しました"),
        "utf8",
      );
      // (a) 規則導入前の progress 入り entry の同一内容の再 add は冪等に返す。
      const again = writeMemory({
        repoRoot: repo,
        input: { ...clean, body: "Green に着手しました" },
      });
      expect(again.memory_id).toBe(first.memory_id);

      // (b) 同じ title で body が異なる再 add は既存保護が先に効く。
      const overwrite = rejectionOf(() =>
        writeMemory({ repoRoot: repo, input: feedback("ordering", "状態: push 成功") }),
      );
      expect(overwrite).toContain("refusing to overwrite existing memory");
      expect(overwrite).not.toContain("memory_progress_statement");

      // (c) secret と進捗語の両方は secret が先。
      const secret = rejectionOf(() =>
        writeMemory({
          repoRoot: repo,
          input: feedback("secret first", `Green に着手しました sk-${"a".repeat(20)}`),
        }),
      );
      expect(secret).toMatch(/secret-like/);

      // (d) raw log と進捗語の両方は raw log が先。
      const raw = rejectionOf(() =>
        writeMemory({
          repoRoot: repo,
          input: feedback(
            "raw first",
            "Green に着手しました\n    at runSuite (src/memory/service.ts:210:14)",
          ),
        }),
      );
      expect(raw).toMatch(/raw log/);
    } finally {
      removeTestTree(repo);
    }
  });

  // CANDIDATE-U-MEMPROG-007 (reason と CLI)
  it("CANDIDATE-U-MEMPROG-007: CLI prints the progress reason without echoing the body", () => {
    const repo = createReceiptRepo();
    try {
      // (a) 進捗語のみ
      const body = "Green に着手しました";
      const progress = runMemoryAdd(repo, [
        "--kind",
        "reference",
        "--title",
        "cli progress",
        "--body",
        body,
      ]);
      expect(progress.status).not.toBe(0);
      expect(progress.stdout).not.toContain("memory: wrote");
      expect(progress.stderr).toContain("memory_progress_statement");
      expect(progress.stderr).toContain("rule: state-phrase");
      expect(progress.stderr).toContain("line: 1");
      expect(progress.stderr).toMatch(/GitHub Issue|PR コメント/);
      expect(progress.stderr).not.toContain(body);

      // (b) isSecretLike は検出しない commit 風の値 + 進捗語
      const commitLike = "deadbeef";
      const commitMixed = runMemoryAdd(repo, [
        "--kind",
        "reference",
        "--title",
        "cli commit-like",
        "--body",
        `commit ${commitLike} を確認\n状態: push 成功`,
      ]);
      expect(commitMixed.status).not.toBe(0);
      expect(commitMixed.stdout).not.toContain("memory: wrote");
      expect(commitMixed.stderr).toContain("memory_progress_statement");
      expect(commitMixed.stderr).toContain("rule: state-label");
      expect(commitMixed.stderr).toContain("line: 2");
      expect(commitMixed.stderr).not.toContain("状態: push 成功");

      // (c) secret-like な値 + 進捗語: secret が先で、memory_progress_statement に丸めない
      const secretLine = `sk-${"b".repeat(20)}`;
      const mixed = runMemoryAdd(repo, [
        "--kind",
        "reference",
        "--title",
        "cli mixed",
        "--body",
        `状態: push 成功\n${secretLine}`,
      ]);
      expect(mixed.status).not.toBe(0);
      expect(mixed.stdout).not.toContain("memory: wrote");
      expect(mixed.stderr).toContain("memory must not contain secret-like values");
      expect(mixed.stderr).not.toContain("memory_progress_statement");
      expect(`${mixed.stdout}${mixed.stderr}`).not.toContain(secretLine);
      expect(memoryFiles(repo)).toEqual([]);
    } finally {
      removeTestTree(repo);
    }
  });

  // CANDIDATE-U-MEMPROG-008 (非遡及と非 I/O)
  it("CANDIDATE-U-MEMPROG-008: does not retro-reject reads, is deterministic and fails closed", () => {
    const repo = tempRepo();
    try {
      const first = writeMemory({
        repoRoot: repo,
        input: feedback("legacy", "PR #2492 を参照する。"),
      });
      const onDisk = join(repo, first.source_path);
      writeFileSync(
        onDisk,
        readFileSync(onDisk, "utf8").replace("PR #2492 を参照する。", "Green に着手しました"),
        "utf8",
      );

      // (a) 既存の進捗語入り entry は読み取り・query で従来どおり返る。
      const corpus = loadMemoryCorpus(repo);
      expect(corpus.findings).toEqual([]);
      expect(queryMemoryEntries(corpus.entries)).toHaveLength(1);

      // (b) 同じ入力で同じ結果。title は line 0、body は 1 始まり。
      const input = { title: "t", body: "一行目\n状態: push 成功" };
      const frozen = Object.freeze({ ...input });
      expect(matchProgressStatement(frozen)).toEqual({ rule: "state-label", line: 2 });
      expect(matchProgressStatement(frozen)).toEqual({ rule: "state-label", line: 2 });
      expect(frozen).toEqual(input);

      // (c) 判定関数が例外を出したら書き込みを拒否する (fail-close)。
      judge.throwNext = true;
      try {
        const message = rejectionOf(() =>
          writeMemory({ repoRoot: repo, input: feedback("judge down", "普通の教訓") }),
        );
        expect(message).toContain("judge failure");
      } finally {
        judge.throwNext = false;
      }
      expect(loadMemoryCorpus(repo).entries).toHaveLength(1);
    } finally {
      removeTestTree(repo);
    }
  });
});

// --- CLI helpers (memory-service.test.ts の receipt CLI と同じ形) ---

const cliPath = resolve("src/cli.ts");

function createReceiptRepo(projectId = "example/progress"): string {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-memprog-cli-"));
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "test@example.invalid"]);
  git(root, ["config", "user.name", "UT-TDD Test"]);
  git(root, ["config", "core.autocrlf", "false"]);
  git(root, ["remote", "add", "origin", `git@github.com:${projectId}.git`]);
  writeFileSync(join(root, "ut-tdd.project.json"), canonicalProjectIdentityBytes(projectId));
  git(root, ["add", "ut-tdd.project.json"]);
  git(root, ["commit", "-q", "-m", "test: seed project identity"]);
  mkdirSync(join(root, ".ut-tdd", "memory"), { recursive: true });
  return root;
}

function runMemoryAdd(cwd: string, args: readonly string[]) {
  return spawnSync(process.execPath, [cliPath, "memory", "add", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: "", UT_TDD_PROJECT_DIR: cwd },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  });
}
