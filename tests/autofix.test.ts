/**
 * issue #2074 Green: `ut-tdd autofix` の oracle (L7 `L7-autofix-before-fail-test-design.md` §3)。
 * AC-100 の黒箱判定 (001〜005、007、015、017、028) は dev/tests/autofix-red.test.ts にある。
 * 本ファイルは純関数 (006、012〜014、016、018、025〜027)、範囲 (011、023)、
 * check-only (008、010、019)、退避の後始末 (028) を判定する。
 * 書き込み手順 (009、021) と pre-push の実 hook (020 の a、022、024) は dev/tests/autofix-write-hook.test.ts にある。
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type AutofixTools,
  classifyTarget,
  emptyResult,
  fixClassA,
  matchesBiomeIncludes,
  planFile,
  renderAutofixResult,
  syntaxSignature,
  type ToolText,
  verifyFormatOnly,
} from "../src/lint/autofix.ts";
import {
  makeTools,
  resolveRanges,
  runAutofix as runAutofixInProcess,
} from "../src/lint/autofix-io.ts";
import { commit, git, makeRepo, read, write } from "./support/autofix-red-fixture.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const ok = (text: string): ToolText => ({ kind: "ok", text });
const passthrough: AutofixTools = {
  format: (_path, text) => ok(text),
  safeFix: (_path, text) => ok(text),
  hasDiagnostics: () => false,
};
const biomeClasses = ["A", "B", "C"] as const;
const UNFORMATTED = "export const a   =  'x'\n";

type Json = {
  mode: string;
  fixed: unknown[];
  pending: unknown[];
  backups: string[];
  wouldFix: string[];
  skippedDirty: string[];
  unfixable: { path: string; rule: string }[];
};
const parse = (stdout: string): Json => JSON.parse(stdout) as Json;

describe("U-AUTOFIX pure: syntax signature, class A, targets, plan", () => {
  it("CANDIDATE-U-AUTOFIX-025: signature ignores quotes, semicolons, trailing commas, parens, numeric spelling", () => {
    const same: [string, string][] = [
      ["export const a = 'x'", 'export const a = "x";'],
      ["const o = { a: 1, b: 2 }", "const o = { a: 1, b: 2, };"],
      ["const v = (1 + 2) * 3", "const v = ((1 + 2)) * 3;"],
      ["const n = 0xFF", "const n = 0xff;"],
      ["const n = 1", "const n = 1.0;"],
      ["const n = 1_000", "const n = 1000;"],
      ["const n = 0xFFn", "const n = 255n;"],
    ];
    for (const [before, after] of same) expect(verifyFormatOnly(before, after), before).toBe(true);
    const different: [string, string][] = [
      ["function f() { return 1; }", "function f() { return 2; }"],
      ["const a = 1;", "const b = 1;"],
      ["const a = 1;", "const a = 2;"],
      ["// one\nconst a = 1;", "// two\nconst a = 1;"],
      ["/*\n a\n*/\nconst a = 1;", "/*\n  a\n*/\nconst a = 1;"],
    ];
    for (const [before, after] of different)
      expect(verifyFormatOnly(before, after), before).toBe(false);
    expect(syntaxSignature("const a = 'x'")).toBe(syntaxSignature('const a = "x";'));
  });

  it("CANDIDATE-U-AUTOFIX-026: class A appends the checkout line ending only", () => {
    expect(fixClassA("a", "lf")).toBe("a\n");
    expect(fixClassA("a", "crlf")).toBe("a\r\n");
    expect(fixClassA("a\n", "lf")).toBe("a\n");
    expect(fixClassA("", "lf")).toBe("");
  });

  it("CANDIDATE-U-AUTOFIX-012: binary, symlink, generated, snapshots, runtime state, and Biome-excluded files are not targets", () => {
    const ctx = {
      biomeIncludes: ["src/**/*.ts", "!src/ignored.ts", "!!src/forced.ts"],
      isBinary: false,
      isSymlink: false,
      generated: false,
    };
    expect(classifyTarget("src/a.ts", ctx)).toEqual({ eligible: true, classes: ["A", "B", "C"] });
    expect(classifyTarget("notes/a.txt", ctx)).toEqual({ eligible: true, classes: ["A"] });
    for (const [path, override] of [
      ["src/a.ts", { isBinary: true }],
      ["src/a.ts", { isSymlink: true }],
      ["src/a.ts", { generated: true }],
      ["src/ignored.ts", {}],
      ["src/forced.ts", {}],
      ["dev/tests/__snapshots__/a.snap", {}],
      [".ut-tdd/state/x.json", {}],
      ["src/a.ts.autofix-orig.0123456789ab.xyz", {}],
    ] as const)
      expect(classifyTarget(path, { ...ctx, ...override }).eligible, path).toBe(false);
    expect(matchesBiomeIncludes("src/x/y.ts", ["src/**/*.ts", "!src/x/**"])).toBe(false);
  });

  it("CANDIDATE-U-AUTOFIX-002 (order): class A is applied first and reported as A for a Biome file", () => {
    const plan = planFile("src/a.ts", "export const a = 1;", {
      classes: biomeClasses,
      tools: passthrough,
    });
    expect(plan.fixedText).toBe("export const a = 1;\n");
    expect(plan.classes).toEqual(["A"]);
  });

  it("CANDIDATE-U-AUTOFIX-006: a formatter that changes the signature is not applied", () => {
    const tools: AutofixTools = {
      ...passthrough,
      format: (_p, text) => ok(text.replace("return 1", "return 2")),
    };
    const plan = planFile("src/a.ts", "function f() { return 1 }\n", {
      classes: biomeClasses,
      tools: tools,
    });
    expect(plan.fixedText).toBeNull();
    expect(plan.unfixable).toEqual([{ path: "src/a.ts", rule: "autofix-not-format-only" }]);
  });

  it("CANDIDATE-U-AUTOFIX-013: a blob that contains CR is an eol-blob-mismatch, not fixed", () => {
    const plan = planFile("notes/a.txt", "a\r\nb\r\n", { classes: ["A"], tools: passthrough });
    expect(plan.fixedText).toBeNull();
    expect(plan.unfixable).toEqual([{ path: "notes/a.txt", rule: "eol-blob-mismatch" }]);
    expect(
      planFile("dev/scripts/x.ps1", "a\nb\n", { classes: ["A"], tools: passthrough }).unfixable,
    ).toEqual([]);
    const result = emptyResult("write");
    result.unfixable.push({ path: "notes/a.txt", rule: "eol-blob-mismatch" });
    expect(renderAutofixResult(result, "text")).toContain("git add --renormalize notes/a.txt");
  });

  it("CANDIDATE-U-AUTOFIX-032: a format-only change in a file with U+26A0 is planned as format-only", () => {
    const root = mkdtempSync(join(tmpdir(), "utautofix-glyph-"));
    try {
      writeFileSync(join(root, "biome.json"), readFileSync(join(process.cwd(), "biome.json")));
      const text = 'export const warn   =  "\u26a0 x"\n';
      const plan = planFile("src/a.ts", text, { classes: biomeClasses, tools: makeTools(root) });
      expect(plan.unfixable).toEqual([]);
      expect(plan.classes).toContain("B");
      expect(plan.fixedText).toContain('"\u26a0 x"');
    } finally {
      removeTestTree(root);
    }
  });

  it("CANDIDATE-U-AUTOFIX-014: a diagnostic that needs --unsafe stays a biome-lint failure", () => {
    const tools: AutofixTools = { ...passthrough, hasDiagnostics: () => true };
    const plan = planFile("src/a.ts", "debugger;\n", { classes: biomeClasses, tools: tools });
    expect(plan.fixedText).toBeNull();
    expect(plan.unfixable).toEqual([{ path: "src/a.ts", rule: "biome-lint" }]);
    const rejected: AutofixTools = { ...passthrough, format: () => ({ kind: "rejected" }) };
    const syntaxError = planFile("src/a.ts", "export function f( {\n", {
      classes: biomeClasses,
      tools: rejected,
    });
    expect(syntaxError.unfixable).toEqual([{ path: "src/a.ts", rule: "biome-lint" }]);
  });

  it("CANDIDATE-U-AUTOFIX-027: a safe lint fix is applied as class C", () => {
    const tools: AutofixTools = {
      ...passthrough,
      safeFix: (_p, text) => ok(text.replace("let z", "const z")),
    };
    const plan = planFile("src/a.ts", "let z = 1;\nexport { z };\n", {
      classes: biomeClasses,
      tools: tools,
    });
    expect(plan.fixedText).toBe("const z = 1;\nexport { z };\n");
    expect(plan.classes).toEqual(["C"]);
    expect(plan.unfixable).toEqual([]);
  });

  it("CANDIDATE-U-AUTOFIX-018: an unavailable formatter fails closed and writes nothing", () => {
    const tools: AutofixTools = { ...passthrough, format: () => ({ kind: "unavailable" }) };
    const plan = planFile("src/a.ts", "export const a=1\n", {
      classes: biomeClasses,
      tools: tools,
    });
    expect(plan.fixedText).toBeNull();
    expect(plan.unfixable).toEqual([{ path: "src/a.ts", rule: "autofix-tool-unavailable" }]);
  });
});

describe("U-AUTOFIX range and git states", () => {
  it("CANDIDATE-U-AUTOFIX-011/023: range resolution from --base, stdin lines, and missing bases", () => {
    const ctx = makeRepo();
    try {
      const head = git(ctx.dir, ["rev-parse", "HEAD"]).trim();
      expect(resolveRanges(ctx.dir, { base: ctx.base })).toEqual([
        { base: ctx.base, target: head },
      ]);
      expect(resolveRanges(ctx.dir, { base: "does-not-exist" })).toEqual({
        rule: "autofix-range-unavailable",
        subject: "does-not-exist",
      });
      expect(resolveRanges(ctx.dir, {})).toEqual({
        rule: "autofix-range-unavailable",
        subject: "origin/main",
      });
      const zero = "0".repeat(40);
      expect(
        resolveRanges(ctx.dir, { stdin: `refs/heads/x ${zero} refs/heads/x ${head}\n` }),
      ).toEqual([]);
      const known = `refs/heads/x ${head} refs/heads/x ${ctx.base}\nrefs/heads/y ${head} refs/heads/y ${ctx.base}\n`;
      expect(resolveRanges(ctx.dir, { stdin: known })).toHaveLength(2);
      const fresh = `refs/heads/z ${head} refs/heads/z ${zero}\n`;
      expect(resolveRanges(ctx.dir, { stdin: fresh })).toEqual({
        rule: "autofix-range-unavailable",
        subject: head.slice(0, 12),
      });
      git(ctx.dir, ["update-ref", "refs/remotes/origin/main", ctx.base]);
      expect(resolveRanges(ctx.dir, { stdin: fresh })).toEqual([{ base: ctx.base, target: head }]);
      expect(resolveRanges(ctx.dir, {})).toEqual([{ base: ctx.base, target: head }]);
      // CI の --check は --base が必須。origin/main == HEAD の空範囲で通さない (023 c)。
      expect(resolveRanges(ctx.dir, { check: true })).toEqual({
        rule: "autofix-range-unavailable",
        subject: "--check requires --base",
      });
    } finally {
      removeTestTree(ctx.dir);
    }
  });

  it("CANDIDATE-U-AUTOFIX-023: --check without --base fails closed even when origin/main == HEAD", () => {
    const ctx = makeRepo();
    try {
      const head = commit(ctx.dir, { "src/a.ts": UNFORMATTED });
      git(ctx.dir, ["update-ref", "refs/remotes/origin/main", head]);
      const run = runAutofixInProcess({ cwd: ctx.dir, check: true, json: true });
      expect(run.exitCode).toBe(1);
      expect(parse(run.stdout).unfixable[0]?.rule).toBe("autofix-range-unavailable");
    } finally {
      removeTestTree(ctx.dir);
    }
  });

  it("CANDIDATE-U-AUTOFIX-023 (two-dot): the range compares the given base and target, not the merge-base", () => {
    const ctx = makeRepo();
    try {
      const bad = commit(ctx.dir, { "notes/a.txt": "no newline" });
      git(ctx.dir, ["checkout", "-q", "-b", "side", ctx.base]);
      const fixedSide = commit(ctx.dir, { "notes/a.txt": "no newline\n" });
      git(ctx.dir, ["checkout", "-q", "-b", "push", bad]);
      const stdin = `refs/heads/push ${bad} refs/heads/side ${fixedSide}\n`;
      const run = runAutofixInProcess({ cwd: ctx.dir, check: false, stdin, json: true });
      expect(parse(run.stdout).fixed.length + parse(run.stdout).wouldFix.length).toBeGreaterThan(0);
    } finally {
      removeTestTree(ctx.dir);
    }
  });

  it("CANDIDATE-U-AUTOFIX-008: a staged-only edit counts as dirty and is not written", () => {
    const ctx = makeRepo();
    try {
      commit(ctx.dir, { "src/a.ts": UNFORMATTED });
      write(ctx.dir, "src/a.ts", "export const a   =  'y'\n");
      git(ctx.dir, ["add", "src/a.ts"]);
      const run = runAutofixInProcess({ cwd: ctx.dir, check: false, base: ctx.base, json: true });
      expect(parse(run.stdout).skippedDirty).toEqual(["src/a.ts"]);
      expect(parse(run.stdout).fixed).toEqual([]);
      expect(read(ctx.dir, "src/a.ts")).toBe("export const a   =  'y'\n");
    } finally {
      removeTestTree(ctx.dir);
    }
  });

  it("CANDIDATE-U-AUTOFIX-010: a pushed sha that is not HEAD is check-only and writes nothing", () => {
    const ctx = makeRepo();
    try {
      const pushed = commit(ctx.dir, { "src/a.ts": UNFORMATTED });
      commit(ctx.dir, { "other.txt": "other\n" });
      const stdin = `refs/heads/x ${pushed} refs/heads/x ${ctx.base}\n`;
      const run = runAutofixInProcess({ cwd: ctx.dir, check: false, stdin, json: true });
      expect(parse(run.stdout).mode).toBe("check-only");
      expect(parse(run.stdout).wouldFix).toEqual(["src/a.ts"]);
      expect(parse(run.stdout).fixed).toEqual([]);
      expect(run.exitCode).toBe(11);
      expect(read(ctx.dir, "src/a.ts")).toBe(UNFORMATTED);
    } finally {
      removeTestTree(ctx.dir);
    }
  });

  it("CANDIDATE-U-AUTOFIX-019: --check reports a fixed-but-uncommitted tree as wouldFix (11), never 10", () => {
    const ctx = makeRepo();
    try {
      commit(ctx.dir, { "src/a.ts": UNFORMATTED });
      expect(
        runAutofixInProcess({ cwd: ctx.dir, check: false, base: ctx.base, json: true }).exitCode,
      ).toBe(10);
      const check = runAutofixInProcess({ cwd: ctx.dir, check: true, base: ctx.base, json: true });
      expect(parse(check.stdout).wouldFix).toEqual(["src/a.ts"]);
      expect(parse(check.stdout).pending).toEqual([]);
      expect(check.exitCode).toBe(11);
    } finally {
      removeTestTree(ctx.dir);
    }
  });

  it("CANDIDATE-U-AUTOFIX-016: a secret-looking file is fixed without its contents appearing in any output", () => {
    const ctx = makeRepo();
    try {
      const secret = `ghp_${"b".repeat(20)}`;
      commit(ctx.dir, { "src/a.ts": `export const token   =  '${secret}'\n` });
      const run = runAutofixInProcess({ cwd: ctx.dir, check: false, base: ctx.base, json: true });
      expect(parse(run.stdout).fixed).toHaveLength(1);
      expect(`${run.stdout}${run.stderr}`).not.toContain(secret);
      const text = runAutofixInProcess({ cwd: ctx.dir, check: true, base: ctx.base, json: false });
      expect(`${text.stdout}${text.stderr}`).not.toContain(secret);
    } finally {
      removeTestTree(ctx.dir);
    }
  });

  it("CANDIDATE-U-AUTOFIX-028 (settle): leftover backups are settled once per run, independent of the range", () => {
    const ctx = makeRepo();
    try {
      const target = commit(ctx.dir, { "src/a.ts": UNFORMATTED });
      const first = runAutofixInProcess({ cwd: ctx.dir, check: false, base: ctx.base, json: true });
      const [backup] = parse(first.stdout).backups as [string];
      expect(existsSync(join(ctx.dir, backup))).toBe(true);
      git(ctx.dir, ["add", "src/a.ts"]);
      git(ctx.dir, ["commit", "-q", "-m", "apply autofix"]);
      // 範囲が空 (起点 == HEAD) でも、前回の退避は後始末される。
      const head = git(ctx.dir, ["rev-parse", "HEAD"]).trim();
      const settled = runAutofixInProcess({ cwd: ctx.dir, check: false, base: head, json: true });
      expect(settled.exitCode).toBe(0);
      expect(existsSync(join(ctx.dir, backup))).toBe(false);
      expect(target).not.toBe(head);
    } finally {
      removeTestTree(ctx.dir);
    }
  });

  it("CANDIDATE-U-AUTOFIX-011 (two refs, same HEAD): a backup made for one ref is not removed by the other in the same run", () => {
    const ctx = makeRepo();
    try {
      const head = commit(ctx.dir, { "src/a.ts": UNFORMATTED });
      const stdin = `refs/heads/x ${head} refs/heads/x ${ctx.base}\nrefs/heads/y ${head} refs/heads/y ${ctx.base}\n`;
      const run = runAutofixInProcess({ cwd: ctx.dir, check: false, stdin, json: true });
      const result = parse(run.stdout);
      expect(result.fixed.length + result.pending.length).toBeGreaterThan(0);
      for (const backup of result.backups) expect(existsSync(join(ctx.dir, backup))).toBe(true);
    } finally {
      removeTestTree(ctx.dir);
    }
  });

  it("CANDIDATE-U-AUTOFIX-012 (jsonc): comments and trailing commas in biome.jsonc do not disable class B", () => {
    const ctx = makeRepo();
    try {
      git(ctx.dir, ["rm", "-q", "biome.json"]);
      write(
        ctx.dir,
        "biome.jsonc",
        '// comment\n{ /* c */ "files": { "includes": ["src/**/*.ts",], }, "formatter": { "indentStyle": "space" }, }\n',
      );
      git(ctx.dir, ["add", "biome.jsonc"]);
      git(ctx.dir, ["commit", "-q", "-m", "jsonc"]);
      const base = git(ctx.dir, ["rev-parse", "HEAD"]).trim();
      commit(ctx.dir, { "src/b.ts": UNFORMATTED });
      const run = runAutofixInProcess({ cwd: ctx.dir, check: true, base, json: true });
      expect(parse(run.stdout).wouldFix).toEqual(["src/b.ts"]);
      expect(run.exitCode).toBe(11);
    } finally {
      removeTestTree(ctx.dir);
    }
  });

  it("CANDIDATE-U-AUTOFIX-012 (unreadable config): an unparsable biome.json fails closed", () => {
    const ctx = makeRepo();
    try {
      commit(ctx.dir, { "biome.json": "{ not json", "src/b.ts": UNFORMATTED });
      const run = runAutofixInProcess({ cwd: ctx.dir, check: true, base: ctx.base, json: true });
      expect(run.exitCode).toBe(1);
    } finally {
      removeTestTree(ctx.dir);
    }
  });

  it("CANDIDATE-U-AUTOFIX-026 (bom): class A keeps a UTF-8 BOM", () => {
    const ctx = makeRepo();
    try {
      commit(ctx.dir, { "dev/scripts/a.ps1": "﻿Write-Host 'x'" });
      const run = runAutofixInProcess({ cwd: ctx.dir, check: false, base: ctx.base, json: true });
      expect(parse(run.stdout).fixed).toHaveLength(1);
      const bytes = readFileSync(join(ctx.dir, "dev/scripts/a.ps1"));
      expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
      expect(bytes.toString("utf8").endsWith("\n")).toBe(true);
    } finally {
      removeTestTree(ctx.dir);
    }
  });

  it("CANDIDATE-U-AUTOFIX-010 (head moved): a target that is no longer HEAD is not written over", () => {
    const ctx = makeRepo();
    try {
      commit(ctx.dir, { "notes/a.txt": "old" });
      const target = git(ctx.dir, ["rev-parse", "HEAD"]).trim();
      commit(ctx.dir, { "notes/a.txt": "FOREIGN" });
      const run = runAutofixInProcess({
        cwd: ctx.dir,
        check: false,
        stdin: `HEAD ${target} refs/heads/main ${ctx.base}\n`,
        json: true,
      });
      expect(parse(run.stdout).mode).toBe("check-only");
      expect(read(ctx.dir, "notes/a.txt")).toBe("FOREIGN");
    } finally {
      removeTestTree(ctx.dir);
    }
  });

  it("CANDIDATE-U-AUTOFIX-018 (range): an unresolvable base fails closed without writing", () => {
    const ctx = makeRepo();
    try {
      commit(ctx.dir, { "src/a.ts": UNFORMATTED });
      const run = runAutofixInProcess({ cwd: ctx.dir, check: false, base: "nope", json: true });
      expect(run.exitCode).toBe(1);
      expect(parse(run.stdout).unfixable[0]?.rule).toBe("autofix-range-unavailable");
      expect(read(ctx.dir, "src/a.ts")).toBe(UNFORMATTED);
    } finally {
      removeTestTree(ctx.dir);
    }
  });
});
