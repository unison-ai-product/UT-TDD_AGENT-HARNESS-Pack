import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkDesignProtection,
  type DesignProtectionResult,
  runDesignProtectionCommand,
} from "../src/github/design-protection.ts";
import {
  type GitCommandPort,
  GitDiffAdapterError,
  SystemGitCommandPort,
} from "../src/github/git-diff.ts";
import { gitTextRaw as git } from "./support/git.ts";
import { removeTestTree } from "./support/temp-tree.ts";

/* oracle: dev/docs/test-design/harness/L7-unit/L7-design-protection-retirement-test-design.md (CANDIDATE-U-DPROT-067〜076) */

const L6 = "dev/docs/design/harness/L6-function-design/featx.md";
const L7 = "docs/test-design/harness/L7-featx.md";
const SEED: Record<string, string> = {
  "src/feature-x.ts": "export const x = 1;\n",
  "src/keep.ts": "export const keep = 1;\n",
  "dev/tests/feature-x.test.ts":
    'it("U-FEATX-001: a", () => {});\nit("U-FEATX-002: b", () => {});\n',
  "dev/tests/other.test.ts": 'it("U-OTHER-001: c", () => {});\n',
  [L7]: "| U-FEATX-001 | a |\n| U-FEATX-002 | b |\n| U-OTHER-001 | c |\n",
  [L6]: "# featx\nkeep line\nfeatx contract A\nfeatx contract B\nfeatx contract C\n",
};
const RETIRE_SUBJECT = "refactor(retire): feature-x を退役";

interface Edit {
  seedExtras?: Record<string, string>;
  write?: Record<string, string>;
  remove?: string[];
  rename?: [string, string][];
  subject?: string;
  /** seed の後・base の前に積む空 commit の subject (merge-base より前の履歴) */
  before?: string[];
  /** 変更 commit の後ろに積む空 commit の subject (head を非 tip にする) */
  after?: string[];
}

const STANDARD: Edit = {
  remove: ["src/feature-x.ts", "dev/tests/feature-x.test.ts"],
  write: {
    [L7]: "| U-OTHER-001 | c |\n",
    [L6]: "# featx\nkeep line\n",
  },
  subject: RETIRE_SUBJECT,
};

function put(root: string, path: string, content: string): void {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function scenario(edit: Edit): { root: string; base: string; head: string } {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-dprot-retire-"));
  git(root, "init", "--quiet");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "UT-TDD test");
  for (const [path, content] of Object.entries({ ...SEED, ...edit.seedExtras }))
    put(root, path, content);
  git(root, "add", "-A");
  git(root, "commit", "--quiet", "-m", "seed");
  for (const subject of edit.before ?? [])
    git(root, "commit", "--quiet", "--allow-empty", "-m", subject);
  const base = git(root, "rev-parse", "HEAD").trim();
  for (const path of edit.remove ?? []) rmSync(join(root, path));
  for (const [path, content] of Object.entries(edit.write ?? {})) put(root, path, content);
  for (const [from, to] of edit.rename ?? []) {
    mkdirSync(dirname(join(root, to)), { recursive: true });
    git(root, "mv", from, to);
  }
  git(root, "add", "-A");
  git(root, "commit", "--quiet", "-m", edit.subject ?? "feat: change");
  for (const subject of edit.after ?? [])
    git(root, "commit", "--quiet", "--allow-empty", "-m", subject);
  return { root, base, head: git(root, "rev-parse", "HEAD").trim() };
}

function check(
  edit: Edit,
  wrap?: (port: GitCommandPort) => GitCommandPort,
): { result: DesignProtectionResult; root: string; base: string; head: string } {
  const s = scenario(edit);
  const port = new SystemGitCommandPort(s.root);
  const result = checkDesignProtection({
    baseRef: s.base,
    headRef: s.head,
    git: wrap ? wrap(port) : port,
  });
  return { result, ...s };
}

function reasons(result: DesignProtectionResult): { code: string; path?: string }[] {
  return (
    (result as unknown as { retirement?: { reasons: { code: string; path?: string }[] } })
      .retirement?.reasons ?? []
  );
}

function cleanup(root: string): void {
  removeTestTree(root);
}

describe("design-protection retirement contract Red", { timeout: 180_000 }, () => {
  it("CANDIDATE-U-DPROT-067: 退役 PR の標準形は PASS し removedIds を返す", () => {
    const { result, root, base, head } = check(STANDARD);
    try {
      expect(result).toMatchObject({ ok: true, violations: [] });
      const retirement = (
        result as unknown as { retirement: { evaluated: boolean; removedIds: string[] } }
      ).retirement;
      expect(retirement.evaluated).toBe(true);
      expect([...retirement.removedIds].sort()).toEqual(["U-FEATX-001", "U-FEATX-002"]);
      const out: string[] = [];
      const code = runDesignProtectionCommand(["--base", base, "--head", head], {
        git: new SystemGitCommandPort(root),
        write: (line) => out.push(line),
      });
      expect(code).toBe(0);
      expect(out[0]).toBe("design-protection: PASS (retirement)");
    } finally {
      cleanup(root);
    }
  });

  it("CANDIDATE-U-DPROT-068: 宣言が無い (scope 違いを含む) 退役形の PR は従来どおり BLOCK", () => {
    for (const subject of [
      "refactor: feature-x を退役",
      "refactor(retirement): feature-x を退役",
      "refactor(Retire): feature-x を退役",
    ]) {
      const { result, root } = check({ ...STANDARD, subject });
      try {
        expect(result.ok).toBe(false);
        expect(result.violations.map((v) => v.code)).toContain("protected-modified");
        expect(reasons(result)).toEqual([]);
        expect((result as unknown as { retirement?: unknown }).retirement).toBeUndefined();
      } finally {
        cleanup(root);
      }
    }
  });

  it("CANDIDATE-U-DPROT-068: 履歴の読み取り範囲 (merge commit / merge-base 前 / 非 tip)", () => {
    // (a) merge commit の subject だけが宣言の形: 除外されるので BLOCK のまま
    const merged = scenario({ ...STANDARD, subject: "feat: change" });
    try {
      const run = (...args: string[]) => git(merged.root, ...args);
      run("checkout", "--quiet", "-b", "pr", merged.head);
      run("checkout", "--quiet", "-b", "main-side", merged.base);
      run("commit", "--quiet", "--allow-empty", "-m", "chore: base advance");
      const mainTip = run("rev-parse", "HEAD").trim();
      run("merge", "--quiet", "--no-ff", "-m", RETIRE_SUBJECT, "pr");
      const mergeHead = run("rev-parse", "HEAD").trim();
      expect(run("rev-parse", `${mergeHead}^1`).trim()).toBe(mainTip);
      const result = checkDesignProtection({
        baseRef: mainTip,
        headRef: mergeHead,
        git: new SystemGitCommandPort(merged.root),
      });
      expect(result.ok).toBe(false);
      expect(result.violations.map((v) => v.code)).toContain("protected-modified");
      expect(reasons(result)).toEqual([]);
      expect((result as unknown as { retirement?: unknown }).retirement).toBeUndefined();
    } finally {
      cleanup(merged.root);
    }

    // (b) 宣言が merge-base より前の commit にだけある (間に通常 commit を挟み、merge-base の祖先にのみ存在)。
    //     (b2) 境界: 宣言が merge-base 自身の commit にある。どちらも除外されて BLOCK のまま
    for (const before of [[RETIRE_SUBJECT, "chore: spacer"], [RETIRE_SUBJECT]]) {
      const early = check({ ...STANDARD, subject: "feat: change", before });
      try {
        expect(early.result.ok).toBe(false);
        expect(early.result.violations.map((v) => v.code)).toContain("protected-modified");
        expect(reasons(early.result)).toEqual([]);
        expect((early.result as unknown as { retirement?: unknown }).retirement).toBeUndefined();
      } finally {
        cleanup(early.root);
      }
    }

    // (c) 宣言が範囲内の非 tip の通常 commit にある: 有効なので PASS
    const nonTip = check({ ...STANDARD, after: ["chore: tip"] });
    try {
      expect(nonTip.result).toMatchObject({ ok: true, violations: [] });
      expect(
        (nonTip.result as unknown as { retirement: { evaluated: boolean } }).retirement.evaluated,
      ).toBe(true);
    } finally {
      cleanup(nonTip.root);
    }
  });

  it("CANDIDATE-U-DPROT-069: 保護対象への契約文の追加行は BLOCK", () => {
    const { result, root } = check({
      ...STANDARD,
      write: { ...STANDARD.write, [L6]: "# featx\nkeep line\nnew contract text\n" },
    });
    try {
      expect(result.ok).toBe(false);
      expect(reasons(result)).toContainEqual({ code: "retire-added-line", path: L6 });
      expect(result.violations.length).toBeGreaterThan(0);
    } finally {
      cleanup(root);
    }
  });

  it("CANDIDATE-U-DPROT-070: 退役注記の形だけが追加行として許可される", () => {
    const note = "> 退役済み (#1084): U-FEATX-001\n";
    const ok = check({
      ...STANDARD,
      write: { ...STANDARD.write, [L6]: `# featx\nkeep line\n${note}` },
    });
    try {
      expect(ok.result.ok).toBe(true);
    } finally {
      cleanup(ok.root);
    }
    const l7Note = check({
      ...STANDARD,
      write: {
        ...STANDARD.write,
        [L7]: "> 退役済み (#1084): U-FEATX-001\n> 退役済み (#1084): U-FEATX-002\n| U-OTHER-001 | c |\n",
      },
    });
    try {
      expect(l7Note.result.ok).toBe(true);
    } finally {
      cleanup(l7Note.root);
    }
    for (const bad of [
      "> 退役済み (#1084): この関数は常に true を返す。\n",
      `> 退役済み (#1084): ${"あ".repeat(61)}\n`,
      "> 退役済み: U-FEATX-001\n",
    ]) {
      const r = check({
        ...STANDARD,
        write: { ...STANDARD.write, [L6]: `# featx\nkeep line\n${bad}` },
      });
      try {
        expect(r.result.ok).toBe(false);
        expect(reasons(r.result)).toContainEqual({ code: "retire-added-line", path: L6 });
      } finally {
        cleanup(r.root);
      }
    }
  });

  it("CANDIDATE-U-DPROT-071: 設計 ID だけが消えて test が残る PR は BLOCK", () => {
    const { result, root } = check({ ...STANDARD, remove: ["src/feature-x.ts"] });
    try {
      expect(result.ok).toBe(false);
      expect(reasons(result).map((r) => r.code)).toContain("retire-id-mismatch");
    } finally {
      cleanup(root);
    }
  });

  it("CANDIDATE-U-DPROT-072: test だけが消えて設計 ID が残る PR は BLOCK", () => {
    const { result, root } = check({
      ...STANDARD,
      write: { [L6]: "# featx\nkeep line\n" },
    });
    try {
      expect(result.ok).toBe(false);
      expect(reasons(result).map((r) => r.code)).toContain("retire-id-mismatch");
    } finally {
      cleanup(root);
    }
  });

  it("CANDIDATE-U-DPROT-071: dual-root new test ID remains and blocks retirement", () => {
    const { result, root } = check({
      ...STANDARD,
      seedExtras: {
        "dev/tests/feature-x-extra.test.ts": SEED["dev/tests/feature-x.test.ts"] ?? "",
      },
    });
    try {
      expect(reasons(result).map((r) => r.code)).toEqual(["retire-id-mismatch"]);
    } finally {
      cleanup(root);
    }
  });

  it("CANDIDATE-U-DPROT-072: dual-root new design ID remains and blocks retirement", () => {
    const { result, root } = check({
      ...STANDARD,
      seedExtras: { "dev/docs/test-design/harness/L7-featx-extra.md": SEED[L7] ?? "" },
    });
    try {
      expect(reasons(result).map((r) => r.code)).toEqual(["retire-id-mismatch"]);
    } finally {
      cleanup(root);
    }
  });

  it("CANDIDATE-U-DPROT-073: 保護 path への追加・rename・実装の移動出しは BLOCK", () => {
    const cases: [Edit, string][] = [
      [
        { ...STANDARD, write: { ...STANDARD.write, "docs/design/harness/new.md": "new\n" } },
        "retire-protected-added",
      ],
      [
        {
          ...STANDARD,
          write: { [L7]: STANDARD.write?.[L7] ?? "" },
          rename: [[L6, "dev/docs/design/harness/L6-function-design/featx2.md"]],
        },
        "retire-protected-renamed",
      ],
      [{ ...STANDARD, rename: [["src/keep.ts", "lib/keep.ts"]] }, "retire-unsupported-violation"],
    ];
    for (const [edit, code] of cases) {
      const r = check(edit);
      try {
        expect(r.result.ok).toBe(false);
        expect(reasons(r.result).map((x) => x.code)).toContain(code);
      } finally {
        cleanup(r.root);
      }
    }
  });

  it("#2764: 複数の退役理由は L6 §5 の code 表順、同 code 内は path の bytes 昇順で並ぶ", () => {
    const r = check({
      ...STANDARD,
      write: {
        [L7]: STANDARD.write?.[L7] ?? "",
        [L6]: "# featx\nkeep line\nnew contract line\n",
        "docs/design/harness/a.md": "a\n",
        "docs/design/harness/Z.md": "z\n",
      },
    });
    try {
      expect(r.result.ok).toBe(false);
      expect(reasons(r.result).map((x) => `${x.code} ${x.path}`)).toEqual([
        "retire-protected-added docs/design/harness/Z.md",
        "retire-protected-added docs/design/harness/a.md",
        `retire-added-line ${L6}`,
      ]);
    } finally {
      cleanup(r.root);
    }
  });

  it("CANDIDATE-U-DPROT-074: 通常の混在 PR は従来どおり BLOCK", () => {
    const plain = check({
      write: { "src/keep.ts": "export const keep = 2;\n", [L6]: "# featx\nchanged\n" },
    });
    try {
      expect(plain.result.ok).toBe(false);
      expect(plain.result.violations.map((v) => v.code)).toEqual(["protected-modified"]);
      expect((plain.result as unknown as { retirement?: unknown }).retirement).toBeUndefined();
    } finally {
      cleanup(plain.root);
    }
    const declared = check({
      subject: RETIRE_SUBJECT,
      write: { "src/keep.ts": "export const keep = 2;\n", [L6]: "# featx\nchanged\n" },
    });
    try {
      expect(declared.result.ok).toBe(false);
      expect(declared.result.violations.map((v) => v.code)).toEqual(["protected-modified"]);
    } finally {
      cleanup(declared.root);
    }
  });

  it("CANDIDATE-U-DPROT-075: ID が消えない退役は BLOCK、git 読み取り失敗も BLOCK", () => {
    const noId = check({
      subject: RETIRE_SUBJECT,
      remove: ["src/feature-x.ts"],
      write: { [L6]: "# featx\nkeep line\n" },
    });
    try {
      expect(noId.result.ok).toBe(false);
      expect(reasons(noId.result).map((r) => r.code)).toContain("retire-no-id");
    } finally {
      cleanup(noId.root);
    }
    const failing = check(STANDARD, (port) => ({
      run(args) {
        if (args[0] === "grep") throw new GitDiffAdapterError("git-command-failed", "boom");
        return port.run(args);
      },
    }));
    try {
      expect(failing.result.ok).toBe(false);
      expect(reasons(failing.result).map((r) => r.code)).toContain("retire-read-failed");
    } finally {
      cleanup(failing.root);
    }
  });

  it("CANDIDATE-U-DPROT-075: dual-root aliases must agree and tree read failure blocks", () => {
    const aliases = [
      "docs/test-design/harness/L7-featx-alias.md",
      "dev/docs/test-design/harness/L7-unit/L7-featx-alias.md",
    ] as const;
    const identical = check({
      ...STANDARD,
      seedExtras: { [aliases[0]]: "U-FEATX-001\n", [aliases[1]]: "U-FEATX-001\n" },
    });
    try {
      expect(reasons(identical.result).map((r) => r.code)).not.toContain("retire-read-failed");
    } finally {
      cleanup(identical.root);
    }
    const different = check({
      ...STANDARD,
      seedExtras: { [aliases[0]]: "U-FEATX-001\n", [aliases[1]]: "U-FEATX-002\n" },
    });
    try {
      expect(reasons(different.result).map((r) => r.code)).toContain("retire-read-failed");
    } finally {
      cleanup(different.root);
    }
    const failingTree = check(STANDARD, (port) => ({
      run(args) {
        if (args[0] === "ls-tree")
          throw new GitDiffAdapterError("git-command-failed", "tree failed");
        return port.run(args);
      },
    }));
    try {
      expect(reasons(failingTree.result).map((r) => r.code)).toContain("retire-read-failed");
    } finally {
      cleanup(failingTree.root);
    }
  });

  it("CANDIDATE-U-DPROT-076: 環境変数で結果が変わらず repo を書かない", () => {
    const s = scenario(STANDARD);
    try {
      const state = () => [
        git(s.root, "rev-parse", "HEAD"),
        git(s.root, "write-tree"),
        git(s.root, "status", "--porcelain=v1", "--untracked-files=all"),
        git(s.root, "count-objects", "-v"),
      ];
      const calls: string[] = [];
      const port = new SystemGitCommandPort(s.root);
      const spy: GitCommandPort = {
        run(args) {
          calls.push(args[0] ?? "");
          return port.run(args);
        },
      };
      const before = state();
      const first = checkDesignProtection({ baseRef: s.base, headRef: s.head, git: spy });
      process.env.UT_TDD_ALLOW_FOREIGN_EDIT = "1";
      process.env.PR_BODY = "retire";
      let second: DesignProtectionResult;
      try {
        second = checkDesignProtection({ baseRef: s.base, headRef: s.head, git: spy });
      } finally {
        delete process.env.UT_TDD_ALLOW_FOREIGN_EDIT;
        delete process.env.PR_BODY;
      }
      expect(second).toEqual(first);
      expect(first.ok).toBe(true);
      expect(state()).toEqual(before);
      expect(new Set(calls).size).toBeGreaterThan(0);
      for (const name of calls)
        expect(["log", "diff", "grep", "ls-tree", "cat-file", "rev-parse", "merge-base"]).toContain(
          name,
        );
      const treeCalls = calls.filter((name) => name === "ls-tree");
      expect(treeCalls.length).toBeGreaterThanOrEqual(2);
    } finally {
      cleanup(s.root);
    }
  });
});
