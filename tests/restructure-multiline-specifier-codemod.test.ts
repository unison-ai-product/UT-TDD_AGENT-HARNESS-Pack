import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { planReferenceRewrites, rewriteBlob } from "../src/restructure/reference-rewrite.ts";
import { scanReferences } from "../src/restructure/reference-scan.ts";

function git(repo: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
}

const SUFFIXES = ["", ".ts", ".js", "/index.ts"];

/** Independent oracle: every relative specifier the TS preprocessor sees must exist after the move. */
function unreachableSpecifiers(files: ReadonlyMap<string, string>): string[] {
  const missing: string[] = [];
  for (const [file, text] of files) {
    const { importedFiles } = ts.preProcessFile(text, true, true);
    for (const { fileName } of importedFiles) {
      if (!fileName.startsWith("./") && !fileName.startsWith("../")) continue;
      const target = posix.normalize(posix.join(posix.dirname(file), fileName));
      if (!SUFFIXES.some((suffix) => files.has(`${target}${suffix}`)))
        missing.push(`${file} -> ${fileName}`);
    }
  }
  return missing.sort();
}

const CONSUMER = [
  "import {",
  "  alpha,",
  "  beta,",
  '} from "../src/lib/a.ts";',
  "import type {",
  "  Shape,",
  '} from "../src/lib/types.ts";',
  "export {",
  "  gamma,",
  "} from",
  '  "../src/lib/b.ts";',
  "export * from '../src/lib/c.ts';",
  "const lazy = await import(",
  '  "../src/lib/d.ts"',
  ");",
  "const required = require(",
  '  "../src/lib/e.ts",',
  ");",
  'const prose = "../src/lib/a.ts is mentioned in a string";',
  "export const used: Shape = { alpha, beta, lazy, required, prose };",
  "",
].join("\n");

describe("restructure codemod multi-line module specifiers (Issue #2237)", () => {
  it("CANDIDATE-U-RCODEMOD-2237M: multi-line import/export/type/dynamic/require specifiers resolve after the move", () => {
    const repo = mkdtempSync(join(tmpdir(), "ut-tdd-multiline-specifier-"));
    try {
      git(repo, ["init", "--quiet"]);
      git(repo, ["config", "user.name", "Fixture"]);
      git(repo, ["config", "user.email", "fixture@example.invalid"]);
      const sources: Record<string, string> = {
        "src/lib/a.ts": "export const alpha = 1;\nexport const beta = 2;\n",
        "src/lib/types.ts": "export interface Shape { [key: string]: unknown }\n",
        "src/lib/b.ts": "export const gamma = 3;\n",
        "src/lib/c.ts": "export const delta = 4;\n",
        "src/lib/d.ts": "export const epsilon = 5;\n",
        "src/lib/e.ts": "export const zeta = 6;\n",
        "tests/consumer.test.ts": CONSUMER,
      };
      for (const [path, text] of Object.entries(sources)) {
        mkdirSync(dirname(join(repo, path)), { recursive: true });
        writeFileSync(join(repo, path), text);
      }
      git(repo, ["add", "."]);
      git(repo, ["commit", "--quiet", "-m", "fixture"]);
      const baseCommit = git(repo, ["rev-parse", "HEAD"]);
      const moves = [{ from: "tests", to: "dev/tests", kind: "dir" as const }];

      const scan = scanReferences({ repo, baseCommit, moves });
      const relative = scan.hits.filter(
        (hit) => hit.file === "tests/consumer.test.ts" && hit.kind === "relative",
      );
      expect(relative.map((hit) => [hit.line, hit.text])).toEqual([
        [4, "../src/lib/a.ts"],
        [7, "../src/lib/types.ts"],
        [11, "../src/lib/b.ts"],
        [12, "../src/lib/c.ts"],
        [14, "../src/lib/d.ts"],
        [17, "../src/lib/e.ts"],
      ]);
      const bytes = readFileSync(join(repo, "tests/consumer.test.ts"));
      for (const hit of relative) {
        expect(bytes.subarray(hit.offset, hit.end).toString("utf8")).toBe(hit.text);
        expect(hit).not.toHaveProperty("resolvedText");
      }

      const others = scan.hits.filter(
        (hit) => hit.file === "tests/consumer.test.ts" && hit.kind !== "relative",
      );
      const plan = planReferenceRewrites({
        hits: scan.hits,
        moves,
        resolutions: others.map((hit) => ({
          file: hit.file,
          blob: hit.blob,
          offset: hit.offset,
          action: "keep" as const,
        })),
      });
      if (!plan.ok) throw new Error(JSON.stringify(plan));
      expect(plan.edits).toHaveLength(6);
      const rewritten = rewriteBlob(bytes, plan.edits);
      if (!rewritten.ok) throw new Error(JSON.stringify(rewritten));

      const after = new Map<string, string>();
      for (const [path, text] of Object.entries(sources))
        if (!path.startsWith("tests/")) after.set(path, text);
      after.set("dev/tests/consumer.test.ts", rewritten.bytes.toString("utf8"));
      expect(unreachableSpecifiers(after)).toEqual([]);
      expect(rewritten.bytes.toString("utf8")).toContain(
        'const prose = "../src/lib/a.ts is mentioned in a string";',
      );

      const unrewritten = new Map(after);
      unrewritten.set("dev/tests/consumer.test.ts", CONSUMER);
      expect(unreachableSpecifiers(unrewritten)).toHaveLength(6);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-U-RCODEMOD-2237E: escaped relative prefixes are judged on the decoded literal, with or without a raw ./ in the blob", () => {
    const repo = mkdtempSync(join(tmpdir(), "ut-tdd-escaped-specifier-"));
    try {
      git(repo, ["init", "--quiet"]);
      git(repo, ["config", "user.name", "Fixture"]);
      git(repo, ["config", "user.email", "fixture@example.invalid"]);
      const escaped = [
        'vi.mock("\\x2e\\x2e/src/lib/a.ts");',
        "import {",
        "  alpha,",
        '} from "\\u002e\\u002e/src/lib/a.ts";',
        'export * from "\\u{2e}\\u{2e}/src/lib/b.ts";',
        "export const used = alpha;",
        "",
      ].join("\n");
      const sources: Record<string, string> = {
        "src/lib/a.ts": "export const alpha = 1;\n",
        "src/lib/b.ts": "export const beta = 2;\n",
        "tests/escaped-only.test.ts": escaped,
        "tests/escaped-mixed.test.ts": `${escaped}import { beta } from "../src/lib/b.ts";\n`,
      };
      expect(sources["tests/escaped-only.test.ts"]).not.toContain("./");
      for (const [path, text] of Object.entries(sources)) {
        mkdirSync(dirname(join(repo, path)), { recursive: true });
        writeFileSync(join(repo, path), text);
      }
      git(repo, ["add", "."]);
      git(repo, ["commit", "--quiet", "-m", "fixture"]);
      const baseCommit = git(repo, ["rev-parse", "HEAD"]);
      const moves = [{ from: "tests", to: "dev/tests", kind: "dir" as const }];

      const scan = scanReferences({ repo, baseCommit, moves });
      const after = new Map<string, string>();
      for (const [path, text] of Object.entries(sources))
        if (!path.startsWith("tests/")) after.set(path, text);
      for (const [file, expected] of [
        ["tests/escaped-only.test.ts", 3],
        ["tests/escaped-mixed.test.ts", 4],
      ] as const) {
        const hits = scan.hits.filter((hit) => hit.file === file && hit.kind === "relative");
        expect(hits.map((hit) => [hit.line, hit.resolvedText ?? hit.text])).toEqual(
          [
            [1, "../src/lib/a.ts"],
            [4, "../src/lib/a.ts"],
            [5, "../src/lib/b.ts"],
            [7, "../src/lib/b.ts"],
          ].slice(0, expected),
        );
        const plan = planReferenceRewrites({ hits, moves, resolutions: [] });
        if (!plan.ok) throw new Error(JSON.stringify(plan));
        expect(plan.edits).toHaveLength(expected);
        const rewritten = rewriteBlob(readFileSync(join(repo, file)), plan.edits);
        if (!rewritten.ok) throw new Error(JSON.stringify(rewritten));
        const text = rewritten.bytes.toString("utf8");
        expect(text).toContain('vi.mock("../../src/lib/a.ts");');
        expect(text).toContain('} from "../../src/lib/a.ts";');
        after.set(`dev/${file}`, text);
      }
      expect(unreachableSpecifiers(after)).toEqual([]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
