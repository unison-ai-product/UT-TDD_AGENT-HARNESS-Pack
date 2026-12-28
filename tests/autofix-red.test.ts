/**
 * issue #2074 (UTV4-FR-084 / UTV4-AC-100) Red tests。
 * 契約: dev/docs/design/harness/L6-function-design/autofix-before-fail.md
 * test-design: dev/docs/test-design/harness/L7-unit/L7-autofix-before-fail-test-design.md (§4 の Red 割り当て)
 *
 * Red の PR (#2090) では全件 `it.fails` (期待 Red) だった。Green の PR で `it` に戻した (test は弱めていない)。各 test は temp の git repo に対する黒箱の呼び出しで、最初の assert は
 * 「契約の JSON (`autofix-result.v1`) が全フィールドの型と path 昇順まで正しく返ること」である。
 * 未実装を「何も変えなかった」ことで通さない。実行された git の subcommand は `GIT_TRACE` で取り、
 * 禁止された操作 (add / commit / stash / checkout / reset ほか) が 0 回であることを確かめる。
 *
 * 範囲: AC-100 (a) = 001〜003、(b) = 004・005、他 runtime を壊さない = 007・015、
 * 終了コード = 017 (黒箱の組合せと、純関数 `exitCodeOf` の全 10 組合せ)、退避 = 028。
 */
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type AutofixResult,
  commit,
  forbiddenGitCalls,
  git,
  makeRepo,
  read,
  runAutofix,
  write,
} from "./support/autofix-red-fixture.ts";
import { importRepoModule } from "./support/repo-layout.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const UNFORMATTED = "export const a   =  'x'\n";
const FORMATTED = 'export const a = "x";\n';
const FFFD = `// ${String.fromCharCode(0xfffd)}\nexport const b = 1;\n`;
const WRITE_NOTICE = /次の write 実行で後始末/;

function withRepo(body: (ctx: { dir: string; base: string }) => void): void {
  const ctx = makeRepo();
  try {
    body(ctx);
  } finally {
    removeTestTree(ctx.dir);
  }
}

function porcelainByPath(dir: string): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const line of git(dir, ["status", "--porcelain"]).split("\n")) {
    if (line.trim() !== "") entries[line.slice(3)] = line.slice(0, 2);
  }
  return entries;
}

function emptyResult(): AutofixResult {
  return {
    schema_version: "autofix-result.v1",
    mode: "write",
    fixed: [],
    pending: [],
    backups: [],
    wouldFix: [],
    skippedDirty: [],
    skippedChanged: [],
    unfixable: [],
    ok: true,
  };
}

describe("issue #2074: autofix before fail (FR-084 / AC-100)", { timeout: 240_000 }, () => {
  it("CANDIDATE-U-AUTOFIX-001 (AC-100 a): format-only file is fixed, check passes, file is shown", () => {
    withRepo(({ dir, base }) => {
      const head = commit(dir, { "src/a.ts": UNFORMATTED });
      const { status, result } = runAutofix(dir, ["--base", base]);
      expect(status).toBe(10);
      expect(result.fixed).toEqual([{ path: "src/a.ts", classes: ["B"] }]);
      expect(result.unfixable).toEqual([]);
      expect(result.ok).toBe(true);
      expect(read(dir, "src/a.ts")).toBe(FORMATTED);
      expect(git(dir, ["rev-parse", "HEAD"]).trim()).toBe(head);
    });
  });

  it("CANDIDATE-U-AUTOFIX-002 (AC-100 a): only a missing final newline is added (class A)", () => {
    withRepo(({ dir, base }) => {
      const text = "line one   \n\n    indented\t\ntrailing  ";
      commit(dir, { "notes/a.txt": text });
      const { status, result } = runAutofix(dir, ["--base", base]);
      expect(status).toBe(10);
      expect(result.fixed).toEqual([{ path: "notes/a.txt", classes: ["A"] }]);
      expect(read(dir, "notes/a.txt")).toBe(`${text}\n`);
    });
  });

  it("CANDIDATE-U-AUTOFIX-003 (AC-100 a): rerun is pending without writing, and clean after commit", () => {
    withRepo(({ dir, base }) => {
      commit(dir, { "src/a.ts": UNFORMATTED });
      expect(runAutofix(dir, ["--base", base]).status).toBe(10);
      const file = join(dir, "src/a.ts");
      const before = {
        text: read(dir, "src/a.ts"),
        mtime: statSync(file).mtimeMs,
        ino: statSync(file).ino,
      };
      const again = runAutofix(dir, ["--base", base]);
      expect(again.status).toBe(10);
      expect(again.result.pending).toEqual([{ path: "src/a.ts", classes: ["B"] }]);
      expect(again.result.fixed).toEqual([]);
      const after = {
        text: read(dir, "src/a.ts"),
        mtime: statSync(file).mtimeMs,
        ino: statSync(file).ino,
      };
      expect(after).toEqual(before);
      git(dir, ["add", "src/a.ts"]);
      git(dir, ["commit", "-q", "-m", "apply autofix"]);
      const clean = runAutofix(dir, ["--base", base]);
      expect(clean.status).toBe(0);
      expect(clean.result.fixed).toEqual([]);
      expect(clean.result.pending).toEqual([]);
      expect(clean.result.unfixable).toEqual([]);
    });
  });

  it("CANDIDATE-U-AUTOFIX-004 (AC-100 b): an unfixable violation alone fails, file untouched", () => {
    withRepo(({ dir, base }) => {
      commit(dir, { "src/b.ts": FFFD });
      const { status, result } = runAutofix(dir, ["--base", base]);
      expect(status).toBe(1);
      expect(result.unfixable).toEqual([{ path: "src/b.ts", rule: "readability" }]);
      expect(result.ok).toBe(false);
      expect(result.fixed).toEqual([]);
      expect(read(dir, "src/b.ts")).toBe(FFFD);
    });
  });

  it("CANDIDATE-U-AUTOFIX-005 (AC-100 b): only the unfixable file is reported as a failure", () => {
    withRepo(({ dir, base }) => {
      commit(dir, { "src/a.ts": UNFORMATTED, "src/b.ts": FFFD });
      const { status, result } = runAutofix(dir, ["--base", base]);
      expect(status).toBe(1);
      expect(result.fixed).toEqual([{ path: "src/a.ts", classes: ["B"] }]);
      expect(result.unfixable).toEqual([{ path: "src/b.ts", rule: "readability" }]);
      expect(read(dir, "src/a.ts")).toBe(FORMATTED);
    });
  });

  it("CANDIDATE-U-AUTOFIX-007: a dirty file is not written and the push is still stopped", () => {
    withRepo(({ dir, base }) => {
      commit(dir, { "src/a.ts": UNFORMATTED });
      const dirty = `${UNFORMATTED}// another runtime's uncommitted edit\n`;
      write(dir, "src/a.ts", dirty);
      const { status, result } = runAutofix(dir, ["--base", base]);
      expect(result.skippedDirty).toEqual(["src/a.ts"]);
      expect(result.fixed).toEqual([]);
      expect(status).toBe(11);
      expect(readFileSync(join(dir, "src/a.ts"), "utf8")).toBe(dirty);
    });
  });

  it("CANDIDATE-U-AUTOFIX-015: never stages, commits, stashes, or touches unrelated files", () => {
    withRepo(({ dir, base }) => {
      const head = commit(dir, { "src/a.ts": UNFORMATTED, "keep.txt": "tracked\n" });
      write(dir, "keep.txt", "tracked, edited by someone else\n");
      write(dir, "untracked.txt", "untracked\n");
      const before = porcelainByPath(dir);
      const { result, gitTrace } = runAutofix(dir, ["--base", base], { trace: true });
      expect(result.fixed).toEqual([{ path: "src/a.ts", classes: ["B"] }]);
      expect(gitTrace).not.toBe("");
      expect(forbiddenGitCalls(gitTrace)).toEqual([]);
      expect(git(dir, ["rev-parse", "HEAD"]).trim()).toBe(head);
      expect(git(dir, ["diff", "--cached", "--name-only"]).trim()).toBe("");
      expect(git(dir, ["stash", "list"]).trim()).toBe("");
      expect(read(dir, "keep.txt")).toBe("tracked, edited by someone else\n");
      expect(read(dir, "untracked.txt")).toBe("untracked\n");
      expect(porcelainByPath(dir)).toEqual({ ...before, "src/a.ts": " M" });
    });
  });

  it("CANDIDATE-U-AUTOFIX-017: exit codes follow the priority order (black-box combinations)", () => {
    withRepo(({ dir, base }) => {
      expect(runAutofix(dir, ["--base", base]).status).toBe(0);
      commit(dir, { "src/a.ts": UNFORMATTED });
      const check = runAutofix(dir, ["--check", "--base", base]);
      expect(check.status).toBe(11);
      expect(check.result.wouldFix).toEqual(["src/a.ts"]);
      expect(check.result.fixed).toEqual([]);
      expect(read(dir, "src/a.ts")).toBe(UNFORMATTED);
    });
    withRepo(({ dir, base }) => {
      commit(dir, { "src/a.ts": UNFORMATTED, "src/c.ts": "export const c   =  1\n" });
      write(dir, "src/c.ts", "export const c   =  1\n// dirty\n");
      const mixed = runAutofix(dir, ["--base", base]);
      expect(mixed.result.fixed).toEqual([{ path: "src/a.ts", classes: ["B"] }]);
      expect(mixed.result.skippedDirty).toEqual(["src/c.ts"]);
      expect(mixed.status).toBe(11);
    });
    withRepo(({ dir, base }) => {
      commit(dir, {
        "src/z.ts": "export const z   =  1\n",
        "src/m.ts": "export const m   =  1\n",
        "src/a.ts": UNFORMATTED,
      });
      const { result } = runAutofix(dir, ["--base", base]);
      expect(result.fixed.map((entry) => entry.path)).toEqual(["src/a.ts", "src/m.ts", "src/z.ts"]);
    });
  });

  it("CANDIDATE-U-AUTOFIX-017 (pure): exitCodeOf covers all ten combinations of the priority order", async () => {
    const mod = (await importRepoModule("src/lint/autofix.ts").catch(() => null)) as {
      exitCodeOf?: (result: AutofixResult) => number;
    } | null;
    expect(mod?.exitCodeOf, "src/lint/autofix.ts must export exitCodeOf").toBeTypeOf("function");
    const exitCodeOf = mod?.exitCodeOf as (result: AutofixResult) => number;
    const fixed = [{ path: "src/a.ts", classes: ["B"] }];
    const withFields = (fields: Partial<AutofixResult>): AutofixResult => ({
      ...emptyResult(),
      ...fields,
    });
    const table: [string, AutofixResult, number][] = [
      ["empty", emptyResult(), 0],
      ["fixed only", withFields({ fixed }), 10],
      ["pending only", withFields({ pending: fixed }), 10],
      ["wouldFix only", withFields({ wouldFix: ["src/a.ts"] }), 11],
      ["skippedDirty only", withFields({ skippedDirty: ["src/a.ts"] }), 11],
      ["skippedChanged only", withFields({ skippedChanged: ["src/a.ts"] }), 11],
      ["fixed and wouldFix", withFields({ fixed, wouldFix: ["src/b.ts"] }), 11],
      ["fixed and skippedDirty", withFields({ fixed, skippedDirty: ["src/b.ts"] }), 11],
      [
        "unfixable only",
        withFields({ unfixable: [{ path: "src/a.ts", rule: "readability" }], ok: false }),
        1,
      ],
      [
        "unfixable and fixed",
        withFields({ fixed, unfixable: [{ path: "src/b.ts", rule: "readability" }], ok: false }),
        1,
      ],
    ];
    for (const [label, input, code] of table) expect(exitCodeOf(input), label).toBe(code);
  });

  it("CANDIDATE-U-AUTOFIX-028 (a): --check keeps a leftover backup, reports it, and leaves the exit code unchanged", () => {
    withRepo(({ dir, base }) => {
      withRepo((other) => {
        commit(dir, { "src/a.ts": UNFORMATTED });
        commit(other.dir, { "src/a.ts": UNFORMATTED });
        const first = runAutofix(dir, ["--base", base]);
        const second = runAutofix(other.dir, ["--base", other.base]);
        expect(first.result.backups).toHaveLength(1);
        expect(second.result.backups).toHaveLength(1);
        const [kept] = first.result.backups as [string];
        const [removed] = second.result.backups as [string];
        expect(read(dir, kept)).toBe(UNFORMATTED);
        removeTestTree(join(other.dir, removed));
        const withBackup = runAutofix(dir, ["--check", "--base", base]);
        const withoutBackup = runAutofix(other.dir, ["--check", "--base", other.base]);
        expect(withBackup.status).toBe(withoutBackup.status);
        expect(withBackup.result).toEqual(withoutBackup.result);
        expect(existsSync(join(dir, kept))).toBe(true);
        expect(read(dir, kept)).toBe(UNFORMATTED);
        expect(withBackup.stderr).toContain(kept);
        expect(withBackup.stderr).toMatch(WRITE_NOTICE);
        expect(withoutBackup.stderr).not.toMatch(WRITE_NOTICE);
        expect(read(dir, "src/a.ts")).toBe(FORMATTED);
        // 不一致の退避 (古いハンドルへの遅れた書き込み) も、--check では消さず、結果を変えない。
        appendFileSync(join(dir, kept), "a late write through an old handle\n");
        const lateText = read(dir, kept);
        const mismatchCheck = runAutofix(dir, ["--check", "--base", base]);
        const baselineCheck = runAutofix(other.dir, ["--check", "--base", other.base]);
        expect(mismatchCheck.status).toBe(baselineCheck.status);
        expect(mismatchCheck.result).toEqual(baselineCheck.result);
        expect(mismatchCheck.result.unfixable.map((entry) => entry.rule)).not.toContain(
          "autofix-conflict",
        );
        expect(existsSync(join(dir, kept))).toBe(true);
        expect(read(dir, kept)).toBe(lateText);
        expect(read(dir, "src/a.ts")).toBe(FORMATTED);
        expect(mismatchCheck.stderr).toContain(kept);
        expect(mismatchCheck.stderr).toMatch(WRITE_NOTICE);
      });
    });
  });

  it("CANDIDATE-U-AUTOFIX-028 (b): the next write run removes a matching backup and keeps a mismatching one", () => {
    withRepo(({ dir, base }) => {
      withRepo((other) => {
        commit(dir, { "src/a.ts": UNFORMATTED });
        commit(other.dir, { "src/a.ts": UNFORMATTED });
        const matching = (
          runAutofix(dir, ["--base", base]).result.backups as string[]
        )[0] as string;
        const mismatching = (
          runAutofix(other.dir, ["--base", other.base]).result.backups as string[]
        )[0] as string;
        appendFileSync(join(other.dir, mismatching), "a late write through an old handle\n");
        const cleaned = runAutofix(dir, ["--base", base]);
        expect(existsSync(join(dir, matching))).toBe(false);
        expect(cleaned.result.unfixable).toEqual([]);
        const conflict = runAutofix(other.dir, ["--base", other.base]);
        expect(existsSync(join(other.dir, mismatching))).toBe(true);
        expect(conflict.result.unfixable.map((entry) => entry.rule)).toContain("autofix-conflict");
        expect(conflict.stdout).toContain(mismatching);
        expect(conflict.status).toBe(1);
      });
    });
  });
});
