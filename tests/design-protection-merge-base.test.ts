import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import * as designProtection from "../src/github/design-protection.ts";
import { type GitCommandPort, GitDiffAdapterError } from "../src/github/git-diff.ts";
import { gitTextRaw as git } from "./support/git.ts";
import { removeTestTree } from "./support/temp-tree.ts";

/* merge-base 基準の設計書保護 (CANDIDATE-U-DPROT-051〜053)。契約は L7 design-protection-diff-gate-test-design §3。 */

const CLI_PATH = join(process.cwd(), "src", "cli.ts");
const GIT_BASE = "a".repeat(40);
const GIT_HEAD = "b".repeat(40);
const encoder = new TextEncoder();

interface Violation {
  code: string;
  path: string;
}

interface CheckResult {
  ok: boolean;
  classification: "implementation" | "non-implementation" | "unknown";
  violations: Violation[];
  error?: { code: string; detail: string };
}

class FakeGit implements GitCommandPort {
  calls: string[][] = [];
  private readonly mergeBaseError: GitDiffAdapterError;

  constructor(mergeBaseError: GitDiffAdapterError) {
    this.mergeBaseError = mergeBaseError;
  }

  run(args: readonly string[]): Uint8Array {
    this.calls.push([...args]);
    if (args[0] === "rev-parse") {
      return encoder.encode(
        args.at(-1)?.includes("base")
          ? `${GIT_BASE}
`
          : `${GIT_HEAD}
`,
      );
    }
    if (args[0] === "merge-base") throw this.mergeBaseError;
    throw new Error(`unexpected git command: ${args.join(" ")}`);
  }
}

function initRepo(files: Record<string, string>): { root: string; base: string } {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-design-protection-"));
  git(root, "init", "--quiet");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "UT-TDD test");
  for (const [path, content] of Object.entries(files)) writeRepoFile(root, path, content);
  commit(root, "seed");
  return { root, base: git(root, "rev-parse", "HEAD").trim() };
}

function writeRepoFile(root: string, path: string, content: string): void {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function commit(root: string, message: string): string {
  git(root, "add", "-A");
  git(root, "commit", "--quiet", "-m", message);
  return git(root, "rev-parse", "HEAD").trim();
}

function removeRepo(root: string): void {
  // `root` is always the unique mkdtempSync path created by initRepo or the test.
  removeTestTree(root);
}

function runCli(root: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: root,
    encoding: "utf8",
    env,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function requireCliJson(run: ReturnType<typeof runCli>): Record<string, unknown> {
  expect(run.error?.message ?? "", "CLI process must start without a spawn error").toBe("");
  expect(run.stdout.trim(), `stderr:\n${run.stderr}`).not.toBe("");
  return JSON.parse(run.stdout) as Record<string, unknown>;
}

describe("design-protection merge-base", () => {
  it("CANDIDATE-U-DPROT-051: main が枝切り後に変えた設計書は枝の変更に数えない", () => {
    const { root } = initRepo({
      "src/a.ts": "before\n",
      "docs/design/harness/x.md": "before\n",
    });
    try {
      const main = git(root, "rev-parse", "--abbrev-ref", "HEAD").trim();
      git(root, "checkout", "--quiet", "-b", "feat");
      writeRepoFile(root, "src/a.ts", "after\n");
      const head = commit(root, "feat src");
      git(root, "checkout", "--quiet", main);
      writeRepoFile(root, "docs/design/harness/x.md", "main moved\n");
      const mainTip = commit(root, "main design change");
      const jsonArgs = ["github", "design-protection", "--json"];
      const run = runCli(root, [...jsonArgs, "--base", mainTip, "--head", head]);
      expect(run.error?.message ?? "", "production CLI must start").toBe("");
      expect(run.status, run.stdout).toBe(0);
      expect(requireCliJson(run)).toMatchObject({ ok: true, violations: [] });
      // CI の base/head 式と等価な形: feat を main tip へ merge した H を作り、H^1 と H で比べる。
      git(root, "checkout", "--quiet", "--detach", mainTip);
      git(root, "merge", "--quiet", "--no-ff", "-m", "merge feat", head);
      const ciRun = runCli(root, [...jsonArgs, "--base", "HEAD^1", "--head", "HEAD"]);
      expect(ciRun.status, ciRun.stdout).toBe(0);
      expect(requireCliJson(ciRun)).toEqual(requireCliJson(run));
    } finally {
      removeRepo(root);
    }
  });

  it("CANDIDATE-U-DPROT-052: 枝自身の設計書変更は merge-base 化後も BLOCK のまま", () => {
    const { root } = initRepo({
      "src/a.ts": "before\n",
      "docs/design/harness/x.md": "before\n",
      "docs/design/harness/y.md": "before\n",
    });
    try {
      const main = git(root, "rev-parse", "--abbrev-ref", "HEAD").trim();
      git(root, "checkout", "--quiet", "-b", "feat");
      writeRepoFile(root, "src/a.ts", "after\n");
      writeRepoFile(root, "docs/design/harness/x.md", "branch edit\n");
      const head = commit(root, "feat src and design");
      git(root, "checkout", "--quiet", main);
      writeRepoFile(root, "docs/design/harness/y.md", "main moved\n");
      const mainTip = commit(root, "main design change");
      const run = runCli(root, [
        "github",
        "design-protection",
        "--base",
        mainTip,
        "--head",
        head,
        "--json",
      ]);
      expect(run.status).toBe(1);
      const result = requireCliJson(run) as unknown as CheckResult;
      expect(result.violations.map((v) => `${v.code}:${v.path}`)).toEqual([
        "protected-modified:docs/design/harness/x.md",
      ]);
    } finally {
      removeRepo(root);
    }
  });

  it("CANDIDATE-U-DPROT-053: merge-base が無ければ git-command-failed で fail-close", () => {
    const fake = new FakeGit(
      new GitDiffAdapterError("git-command-failed", "fixture no merge-base"),
    );
    const result = designProtection.checkDesignProtection({
      baseRef: "base",
      headRef: "head",
      git: fake,
    });
    expect(result).toMatchObject({
      ok: false,
      classification: "unknown",
      violations: [],
      error: { code: "git-command-failed" },
    });
    expect(fake.calls.some((call) => call[0] === "diff")).toBe(false);

    const { root: rootA } = initRepo({ "src/a.ts": "a\n" });
    const { root: rootB } = initRepo({ "src/b.ts": "b\n" });
    try {
      git(rootA, "fetch", "--quiet", rootB, "HEAD");
      const run = runCli(rootA, [
        "github",
        "design-protection",
        "--base",
        "FETCH_HEAD",
        "--head",
        "HEAD",
      ]);
      expect(run.status).toBe(1);
      expect(run.stdout).toContain("git-command-failed");
    } finally {
      removeRepo(rootA);
      removeRepo(rootB);
    }
  });
});
