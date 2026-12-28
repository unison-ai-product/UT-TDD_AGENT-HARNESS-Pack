import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { planReferenceRewrites, rewriteBlob } from "../src/restructure/reference-rewrite.ts";
import { scanReferences } from "../src/restructure/reference-scan.ts";

function git(repo: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
}

describe("Vitest mock lifecycle codemod candidates", () => {
  it("finds the 20 pinned fixture spans and rewrites their exact byte ranges", () => {
    const repo = mkdtempSync(join(tmpdir(), "ut-tdd-vitest-mock-codemod-"));
    try {
      git(repo, ["init", "--quiet"]);
      git(repo, ["config", "user.name", "Fixture"]);
      git(repo, ["config", "user.email", "fixture@example.invalid"]);
      mkdirSync(join(repo, "src"), { recursive: true });
      mkdirSync(join(repo, "tests"), { recursive: true });
      writeFileSync(join(repo, ".gitattributes"), "tests/design-root.test.ts -text\n");
      for (let index = 0; index < 13; index += 1) {
        writeFileSync(
          join(repo, "src", `mod${index}.ts`),
          `export const value${index} = ${index};\n`,
        );
      }
      const methods = [
        ...Array.from({ length: 14 }, () => "mock"),
        ...Array.from({ length: 3 }, () => "doMock"),
        ...Array.from({ length: 3 }, () => "doUnmock"),
      ];
      let methodIndex = 0;
      const testPaths: string[] = [];
      for (let fileIndex = 0; fileIndex < 13; fileIndex += 1) {
        const name = fileIndex === 0 ? "design-root.test.ts" : `fixture-${fileIndex}.test.ts`;
        const path = `tests/${name}`;
        testPaths.push(path);
        const callCount = fileIndex < 7 ? 2 : 1;
        const lines: string[] = fileIndex === 0 ? ["// 日本語 prefix before AST offsets"] : [];
        for (let call = 0; call < callCount; call += 1) {
          const method = methods[methodIndex++];
          const specifier = `../src/mod${fileIndex}.ts`;
          const rawSpecifier =
            fileIndex === 0 && call === 0 ? `../src/mod\\u0030.ts?raw#fragment` : specifier;
          const quote = (methodIndex + fileIndex) % 2 === 0 ? "'" : '"';
          if (call === 0 && fileIndex === 0) {
            lines.push(
              `vi.${method} ( ${quote}${rawSpecifier}${quote} /* comment */, () => ({}) );`,
            );
          } else {
            lines.push(`vi.${method}(${quote}${rawSpecifier}${quote})`);
          }
        }
        if (fileIndex === 0) {
          lines.push('vi.mock(import("../src/mod0.ts"));');
          lines.push('vi.mocked("../src/mod0.ts");');
          lines.push('vi.doUnMock("../src/mod0.ts");');
          lines.push('vi.mock("../src/mod0.ts" + ".bak");');
          lines.push("vi.mock(packageName);");
          lines.push('vi.mock("vitest");');
          lines.push('const text = "vi.mock(\\"../src/mod0.ts\\")";');
          lines.push('// vi.unmock("../src/mod0.ts")');
          lines.push('const template = `vi.doMock("../src/mod0.ts")`;');
          lines.push('const regex = /vi\\.mock\\("\\.\\.\\/src\\/mod0\\.ts"\\)/;');
          lines.push("vi.mock('../src/mod0.ts\\x3fraw')");
        }
        const eol = fileIndex === 0 ? "\r\n" : "\n";
        writeFileSync(join(repo, path), Buffer.from(`${lines.join(eol)}${eol}`, "utf8"));
      }
      git(repo, ["add", "."]);
      git(repo, ["commit", "--quiet", "-m", "fixture"]);
      const baseCommit = git(repo, ["rev-parse", "HEAD"]);
      const crlfBlob = execFileSync("git", [
        "-C",
        repo,
        "cat-file",
        "blob",
        `${baseCommit}:tests/design-root.test.ts`,
      ]);
      expect(crlfBlob.includes(Buffer.from("\r\n"))).toBe(true);
      expect(crlfBlob.toString("utf8").replaceAll("\r\n", "").includes("\n")).toBe(false);
      const moves = [
        { from: "src", to: "dev/src", kind: "dir" as const },
        {
          from: "tests/design-root.test.ts",
          to: "dev/tests/nested/design-root.test.ts",
          kind: "file" as const,
        },
        ...testPaths
          .filter((path) => path !== "tests/design-root.test.ts")
          .map((from) => ({
            from,
            to: `dev/tests/${from.slice("tests/".length)}`,
            kind: "file" as const,
          })),
      ];

      const scan = scanReferences({ repo, baseCommit, moves });
      const relative = scan.hits.filter((hit) => hit.kind === "relative");
      const lifecycle = relative.filter((hit) => {
        const bytes = readFileSync(join(repo, hit.file));
        const start = bytes.lastIndexOf(10, hit.offset - 1) + 1;
        const end = bytes.indexOf(10, hit.end);
        const line = bytes.subarray(start, end < 0 ? bytes.length : end).toString("utf8");
        return (
          /\bvi\.(?:mock|doMock|unmock|doUnmock)\s*\(/.test(line) &&
          !line.includes("vi.mock(import(")
        );
      });
      expect(lifecycle).toHaveLength(20);
      expect(new Set(lifecycle.map((hit) => hit.file)).size).toBe(13);
      expect(lifecycle.filter((hit) => hit.text.startsWith("../src/mod"))).toHaveLength(20);
      const lifecycleCounts = lifecycle.reduce<Record<string, number>>((counts, hit) => {
        const bytes = readFileSync(join(repo, hit.file));
        const start = bytes.lastIndexOf(10, hit.offset - 1) + 1;
        const end = bytes.indexOf(10, hit.end);
        const line = bytes.subarray(start, end < 0 ? bytes.length : end).toString("utf8");
        const method = /\bvi\.(mock|doMock|unmock|doUnmock)\s*\(/.exec(line)?.[1];
        if (method) counts[method] = (counts[method] ?? 0) + 1;
        return counts;
      }, {});
      expect(lifecycleCounts).toEqual({ mock: 14, doMock: 3, doUnmock: 3 });
      expect(
        relative.filter(
          (hit) => hit.file.startsWith("tests/") && hit.text.startsWith("../src/mod"),
        ),
      ).toHaveLength(21);
      expect(relative.filter((hit) => hit.file === "tests/design-root.test.ts")).toHaveLength(3);
      const crlfBytes = readFileSync(join(repo, "tests/design-root.test.ts"));
      const escapedCall = scan.hits.find(
        (hit) =>
          hit.file === "tests/design-root.test.ts" &&
          hit.resolvedText === "../src/mod0.ts" &&
          hit.text.includes("\\u0030"),
      );
      if (!escapedCall) throw new Error("expected an escaped string literal span");
      expect(crlfBytes.subarray(escapedCall.offset, escapedCall.end).toString("utf8")).toBe(
        escapedCall.text,
      );
      const unicodeCall = scan.hits.find(
        (hit) => hit.file === "tests/design-root.test.ts" && hit.text.includes("mod0"),
      );
      if (!unicodeCall) throw new Error("expected a moved mock literal");
      expect(crlfBytes.subarray(unicodeCall.offset, unicodeCall.end).toString("utf8")).toBe(
        unicodeCall.text,
      );

      const escapedSuffix = scan.hits.find(
        (hit) =>
          hit.file === "tests/design-root.test.ts" && hit.line === 14 && hit.kind === "ambiguous",
      );
      if (!escapedSuffix) throw new Error("expected escaped query suffix to fail closed");
      expect(escapedSuffix.text).toContain("\\x3f");
      const falsePositivePaths = scan.hits.filter(
        (hit) =>
          hit.file === "tests/design-root.test.ts" && hit.kind === "ambiguous" && hit.line !== 14,
      );
      expect(falsePositivePaths.map((hit) => [hit.line, hit.from, hit.text])).toEqual(
        [5, 6, 7, 10, 11, 12, 13].map((line) => [line, "src", "src"]),
      );
      const rejectedPlan = planReferenceRewrites({ hits: scan.hits, moves, resolutions: [] });
      expect(rejectedPlan).toMatchObject({ ok: false, reason: "rewrite_unresolved" });
      if (rejectedPlan.ok)
        throw new Error("expected explicit resolution for legacy ambiguous path hits");
      expect(rejectedPlan.unresolved.map((hit) => [hit.line, hit.from, hit.text])).toEqual(
        [...falsePositivePaths, escapedSuffix].map((hit) => [hit.line, hit.from, hit.text]),
      );

      const plan = planReferenceRewrites({
        hits: scan.hits,
        moves,
        resolutions: [...falsePositivePaths, escapedSuffix].map((hit) => ({
          file: hit.file,
          blob: hit.blob,
          offset: hit.offset,
          action: "keep" as const,
        })),
      });
      expect(plan.ok).toBe(true);
      if (!plan.ok) throw new Error(JSON.stringify(plan));
      expect(plan.edits.filter((edit) => edit.file.startsWith("tests/fixture-"))).toHaveLength(0);
      expect(plan.edits.filter((edit) => edit.file === "tests/design-root.test.ts")).toHaveLength(
        3,
      );
      const designBytes = readFileSync(join(repo, "tests/design-root.test.ts"));
      const rewritten = rewriteBlob(
        designBytes,
        plan.edits.filter((edit) => edit.file === "tests/design-root.test.ts"),
      );
      expect(rewritten.ok).toBe(true);
      if (!rewritten.ok) throw new Error(JSON.stringify(rewritten));
      const rewrittenText = rewritten.bytes.toString("utf8");
      expect(rewrittenText).not.toContain('vi.mock(import("../src/mod0.ts"))');
      expect(rewrittenText).toContain('vi.mocked("../src/mod0.ts")');
      expect(rewrittenText).toContain('vi.doUnMock("../src/mod0.ts")');
      expect(rewrittenText).toContain('vi.mock("../src/mod0.ts" + ".bak")');
      expect(rewrittenText).toContain("vi.mock(packageName)");
      expect(rewrittenText).toContain("vi.mock('../src/mod0.ts\\x3fraw')");
      expect(rewrittenText).toContain('vi.mock(import("../../src/mod0.ts"))');
      expect(rewrittenText).toContain("../../src/mod0.ts");
      expect(rewrittenText).toContain("../../src/mod0.ts?raw#fragment");
      for (const index of [1, 2]) {
        const path = `tests/fixture-${index}.test.ts`;
        expect(plan.edits.some((edit) => edit.file === path)).toBe(false);
        const fixtureBytes = readFileSync(join(repo, path));
        const fixtureRewrite = rewriteBlob(
          fixtureBytes,
          plan.edits.filter((edit) => edit.file === path),
        );
        expect(fixtureRewrite.ok).toBe(true);
        if (!fixtureRewrite.ok) throw new Error(JSON.stringify(fixtureRewrite));
        expect(fixtureRewrite.bytes).toEqual(fixtureBytes);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("recognizes direct vi.unmock without treating comments or strings as calls", () => {
    const repo = mkdtempSync(join(tmpdir(), "ut-tdd-vitest-unmock-"));
    try {
      git(repo, ["init", "--quiet"]);
      git(repo, ["config", "user.name", "Fixture"]);
      git(repo, ["config", "user.email", "fixture@example.invalid"]);
      mkdirSync(join(repo, "src"), { recursive: true });
      mkdirSync(join(repo, "tests"), { recursive: true });
      writeFileSync(join(repo, "src", "target.ts"), "export {};\n");
      const testPath = join(repo, "tests", "unmock.test.ts");
      writeFileSync(
        testPath,
        `vi.unmock('../src/target.ts')\n// vi.unmock('../src/target.ts')\nconst s = "vi.unmock('../src/target.ts')"\nvi.mock(\`../src/target.ts?raw#v1\`)\n`,
      );
      git(repo, ["add", "."]);
      git(repo, ["commit", "--quiet", "-m", "fixture"]);
      const baseCommit = git(repo, ["rev-parse", "HEAD"]);
      const moves = [{ from: "src/target.ts", to: "product/target.ts", kind: "file" as const }];
      const scan = scanReferences({ repo, baseCommit, moves });
      const lifecycle = scan.hits.filter(
        (hit) => hit.file === "tests/unmock.test.ts" && hit.kind === "relative",
      );
      expect(lifecycle).toHaveLength(1);
      expect(
        scan.hits.some(
          (hit) => hit.file === "tests/unmock.test.ts" && hit.line === 4 && hit.kind === "relative",
        ),
      ).toBe(false);
      const hit = lifecycle[0];
      if (!hit) throw new Error("expected a vi.unmock reference hit");
      expect(readFileSync(testPath).subarray(hit.offset, hit.end).toString("utf8")).toBe(
        "../src/target.ts",
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("recomputes a specifier when only its source file moves", () => {
    const repo = mkdtempSync(join(tmpdir(), "ut-tdd-vitest-source-only-move-"));
    try {
      git(repo, ["init", "--quiet"]);
      git(repo, ["config", "user.name", "Fixture"]);
      git(repo, ["config", "user.email", "fixture@example.invalid"]);
      mkdirSync(join(repo, "src"), { recursive: true });
      mkdirSync(join(repo, "tests"), { recursive: true });
      writeFileSync(join(repo, "src", "stable.ts"), "export {};\n");
      writeFileSync(join(repo, "tests", "moving.test.ts"), "vi.mock('../src/stable.ts?raw#v1');\n");
      git(repo, ["add", "."]);
      git(repo, ["commit", "--quiet", "-m", "fixture"]);
      const baseCommit = git(repo, ["rev-parse", "HEAD"]);
      const moves = [
        {
          from: "tests/moving.test.ts",
          to: "dev/tests/nested/moving.test.ts",
          kind: "file" as const,
        },
      ];
      const scan = scanReferences({ repo, baseCommit, moves });
      const hits = scan.hits.filter(
        (hit) => hit.file === "tests/moving.test.ts" && hit.kind === "relative",
      );
      expect(hits).toHaveLength(1);
      const plan = planReferenceRewrites({ hits, moves, resolutions: [] });
      expect(plan.ok).toBe(true);
      if (!plan.ok) throw new Error(JSON.stringify(plan));
      expect(plan.edits).toHaveLength(1);
      const source = readFileSync(join(repo, "tests", "moving.test.ts"));
      const rewritten = rewriteBlob(source, plan.edits);
      expect(rewritten.ok).toBe(true);
      if (!rewritten.ok) throw new Error(JSON.stringify(rewritten));
      expect(rewritten.bytes.toString("utf8")).toBe("vi.mock('../../../src/stable.ts?raw#v1');\n");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("keeps query and hash bytes untouched when a moved mock keeps the same relative path", () => {
    const repo = mkdtempSync(join(tmpdir(), "ut-tdd-vitest-mock-stable-relative-"));
    try {
      git(repo, ["init", "--quiet"]);
      git(repo, ["config", "user.name", "Fixture"]);
      git(repo, ["config", "user.email", "fixture@example.invalid"]);
      mkdirSync(join(repo, "src"), { recursive: true });
      mkdirSync(join(repo, "tests"), { recursive: true });
      writeFileSync(join(repo, "src", "stable.ts"), "export {};\n");
      const source = Buffer.from("vi.mock('../src/stable.ts?raw#v1');\n", "utf8");
      writeFileSync(join(repo, "tests", "stable.test.ts"), source);
      git(repo, ["add", "."]);
      git(repo, ["commit", "--quiet", "-m", "fixture"]);
      const baseCommit = git(repo, ["rev-parse", "HEAD"]);
      const moves = [
        { from: "src", to: "dev/src", kind: "dir" as const },
        { from: "tests", to: "dev/tests", kind: "dir" as const },
      ];
      const scan = scanReferences({ repo, baseCommit, moves });
      const hits = scan.hits.filter(
        (hit) => hit.file === "tests/stable.test.ts" && hit.kind === "relative",
      );
      expect(hits).toHaveLength(1);
      const hit = hits[0];
      if (!hit) throw new Error("expected a relative vi.mock hit");
      expect(source.subarray(hit.offset, hit.end).toString("utf8")).toBe("../src/stable.ts");
      const plan = planReferenceRewrites({ hits, moves, resolutions: [] });
      expect(plan).toEqual({ ok: true, edits: [] });
      if (!plan.ok) throw new Error(JSON.stringify(plan));
      const rewritten = rewriteBlob(source, plan.edits);
      expect(rewritten.ok).toBe(true);
      if (!rewritten.ok) throw new Error(JSON.stringify(rewritten));
      expect(rewritten.bytes).toEqual(source);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("leaves no-substitution template mock specifiers outside the direct string-literal scan", () => {
    const repo = mkdtempSync(join(tmpdir(), "ut-tdd-vitest-mock-template-scope-"));
    try {
      git(repo, ["init", "--quiet"]);
      git(repo, ["config", "user.name", "Fixture"]);
      git(repo, ["config", "user.email", "fixture@example.invalid"]);
      mkdirSync(join(repo, "src"), { recursive: true });
      mkdirSync(join(repo, "tests"), { recursive: true });
      writeFileSync(join(repo, "src", "target.ts"), "export {};\n");
      writeFileSync(
        join(repo, "tests", "template.test.ts"),
        "vi.mock(`../src/target.ts?raw#v1`);\n",
      );
      git(repo, ["add", "."]);
      git(repo, ["commit", "--quiet", "-m", "fixture"]);
      const baseCommit = git(repo, ["rev-parse", "HEAD"]);
      const moves = [{ from: "src", to: "dev/src", kind: "dir" as const }];
      const scan = scanReferences({ repo, baseCommit, moves });
      expect(
        scan.hits.filter((hit) => hit.file === "tests/template.test.ts" && hit.kind === "relative"),
      ).toHaveLength(0);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("fails closed when a query delimiter is escaped in the literal source", () => {
    const repo = mkdtempSync(join(tmpdir(), "ut-tdd-vitest-mock-escaped-suffix-"));
    try {
      git(repo, ["init", "--quiet"]);
      git(repo, ["config", "user.name", "Fixture"]);
      git(repo, ["config", "user.email", "fixture@example.invalid"]);
      mkdirSync(join(repo, "src"), { recursive: true });
      mkdirSync(join(repo, "tests"), { recursive: true });
      writeFileSync(join(repo, "src", "target.ts"), "export {};\n");
      const literal = "vi.mock('../src/target.ts\\x3fraw');\n";
      writeFileSync(join(repo, "tests", "escaped-suffix.test.ts"), literal);
      git(repo, ["add", "."]);
      git(repo, ["commit", "--quiet", "-m", "fixture"]);
      const baseCommit = git(repo, ["rev-parse", "HEAD"]);
      const moves = [
        { from: "src", to: "dev/src", kind: "dir" as const },
        { from: "tests", to: "dev/tests", kind: "dir" as const },
      ];
      const scan = scanReferences({ repo, baseCommit, moves });
      const hits = scan.hits.filter((hit) => hit.file === "tests/escaped-suffix.test.ts");
      expect(hits.some((hit) => hit.kind === "relative")).toBe(false);
      expect(hits.some((hit) => hit.kind === "ambiguous")).toBe(true);
      const plan = planReferenceRewrites({ hits, moves, resolutions: [] });
      expect(plan).toMatchObject({ ok: false, reason: "rewrite_unresolved" });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
