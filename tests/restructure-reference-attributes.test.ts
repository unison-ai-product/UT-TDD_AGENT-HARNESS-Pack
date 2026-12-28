import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { listTreeFiles } from "../src/restructure/git-tree.ts";
import {
  checkMovedAttributes,
  parseBaseTreeAttributeOutput,
  readBaseTreeAttributes,
} from "../src/restructure/reference-attributes.ts";
import { mapMovedPath, type RewriteMove } from "../src/restructure/reference-rewrite.ts";

function git(root: string, args: readonly string[]): Buffer {
  return execFileSync("git", ["-C", root, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function legacyAttributeValuesForPaths(
  repo: string,
  baseCommit: string,
  paths: readonly string[],
): Map<string, string[]> {
  const temporaryRoot = mkdtempSync(join(tmpdir(), "ut-tdd-attribute-legacy-"));
  try {
    const gitDirectory = join(temporaryRoot, "gitdir");
    const emptyAttributesFile = join(temporaryRoot, "attributes");
    writeFileSync(emptyAttributesFile, Buffer.alloc(0));
    git(repo, ["init", "--bare", "--template=", gitDirectory]);
    const objectDirectory = git(repo, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "objects",
    ])
      .toString("utf8")
      .trim();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_DIR: gitDirectory,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: objectDirectory,
      GIT_ATTR_NOSYSTEM: "1",
    };
    delete env.GIT_WORK_TREE;
    delete env.GIT_COMMON_DIR;
    delete env.GIT_INDEX_FILE;
    const result = new Map<string, string[]>();
    for (const path of paths) {
      const output = execFileSync(
        "git",
        [
          "-C",
          repo,
          "-c",
          `core.attributesFile=${emptyAttributesFile}`,
          "check-attr",
          `--source=${baseCommit}`,
          "-z",
          "-a",
          "--",
          path,
        ],
        { env, encoding: "buffer", stdio: ["ignore", "pipe", "pipe"] },
      );
      const fields = output.toString("utf8").split("\0");
      fields.pop();
      if (fields.length % 3 !== 0) throw new Error("legacy git check-attr output was malformed");
      const values: string[] = [];
      for (let index = 0; index < fields.length; index += 3) {
        if (
          fields[index] !== path ||
          fields[index + 1] === undefined ||
          fields[index + 2] === undefined
        ) {
          throw new Error("legacy git check-attr output contained an unexpected record");
        }
        values.push(`${fields[index + 1]}\0${fields[index + 2]}`);
      }
      result.set(
        path,
        values.sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right))),
      );
    }
    return result;
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

function movedPaths(baseCommit: string, moves: readonly RewriteMove[]): string[] {
  const paths: string[] = [];
  for (const entry of listTreeFiles(process.cwd(), baseCommit)) {
    const destination = mapMovedPath(entry.path, moves);
    if (destination && destination !== entry.path) paths.push(entry.path, destination);
  }
  return [...new Set(paths)];
}

describe("base-tree attribute isolation", () => {
  it("parses batch NUL records and rejects malformed, duplicate, or unexpected records", () => {
    const values = parseBaseTreeAttributeOutput(
      Buffer.from("b.md\0eol\0lf\0a.md\0text\0auto\0b.md\0text\0set\0", "utf8"),
      ["a.md", "b.md", "a.md"],
    );
    expect(values).toEqual(
      new Map([
        ["a.md", ["text\0auto"]],
        ["b.md", ["eol\0lf", "text\0set"]],
      ]),
    );
    expect(() => parseBaseTreeAttributeOutput(Buffer.from("x.md\0text\0set"), ["x.md"])).toThrow(
      "unterminated NUL output",
    );
    expect(() =>
      parseBaseTreeAttributeOutput(Buffer.from("x.md\0text\0", "utf8"), ["x.md"]),
    ).toThrow("malformed NUL output");
    expect(() =>
      parseBaseTreeAttributeOutput(Buffer.from("x.md\0text\0set\0x.md\0text\0auto\0", "utf8"), [
        "x.md",
      ]),
    ).toThrow("duplicate attribute record");
    expect(() =>
      parseBaseTreeAttributeOutput(Buffer.from("y.md\0text\0set\0", "utf8"), ["x.md"]),
    ).toThrow("unexpected record");
  });

  // Explicit long-running oracle: $env:UT_TDD_COMPARE_FULL_ATTRIBUTES='1'; node dev/scripts/run-vitest-snapshot.ts dev/tests/restructure-reference-attributes.test.ts
  it(
    "detects committed attribute changes and ignores ambient sources; optionally compares the production table",
    () => {
      const root = mkdtempSync(join(tmpdir(), "ut-tdd-restructure-attrs-"));
      const globalHome = mkdtempSync(join(tmpdir(), "ut-tdd-restructure-global-"));
      const priorGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
      try {
        git(root, ["init", "--quiet"]);
        git(root, ["config", "user.name", "Fixture"]);
        git(root, ["config", "user.email", "fixture@example.invalid"]);
        writeFileSync(
          join(root, ".gitattributes"),
          "x.ps1 text eol=crlf\ny.ps1 text eol=crlf\n",
          "utf8",
        );
        writeFileSync(join(root, "x.ps1"), "old\n", "utf8");
        writeFileSync(join(root, "y.ps1"), "old\n", "utf8");
        git(root, ["add", ".gitattributes", "x.ps1", "y.ps1"]);
        git(root, ["commit", "--quiet", "-m", "base"]);
        const baseCommit = git(root, ["rev-parse", "HEAD"]).toString("ascii").trim();

        const globalAttributes = join(globalHome, "attributes");
        const globalConfig = join(globalHome, "config");
        writeFileSync(globalAttributes, "x.md eol=crlf\n", "utf8");
        writeFileSync(
          globalConfig,
          `[core]\n\tattributesFile = ${globalAttributes.replaceAll("\\", "/")}\n`,
          "utf8",
        );
        process.env.GIT_CONFIG_GLOBAL = globalConfig;
        writeFileSync(join(root, ".gitattributes"), "x.ps1 text eol=crlf\nx.md eol=crlf\n", "utf8");
        mkdirSync(join(root, ".git", "info"), { recursive: true });
        writeFileSync(join(root, ".git", "info", "attributes"), "x.md eol=crlf\n", "utf8");

        const requestedOrder = readBaseTreeAttributes({
          repo: root,
          baseCommit,
          paths: ["y.ps1", "x.ps1", "y.ps1"],
        });
        expect([...requestedOrder.keys()]).toEqual(["y.ps1", "x.ps1"]);

        const committedChange = checkMovedAttributes({
          repo: root,
          baseCommit,
          moves: [
            { from: "x.ps1", to: "x.md", kind: "file" },
            { from: "y.ps1", to: "y.md", kind: "file" },
          ],
          entries: [
            { mode: "100644", oid: "b".repeat(40), path: "y.ps1" },
            { mode: "100644", oid: "a".repeat(40), path: "x.ps1" },
          ],
        });
        expect(committedChange).toEqual({
          ok: false,
          reason: "attribute_change",
          paths: ["y.ps1", "y.md"],
        });

        const ambientOnlyChange = checkMovedAttributes({
          repo: root,
          baseCommit,
          moves: [{ from: "before.md", to: "after.md", kind: "file" }],
          entries: [{ mode: "100644", oid: "b".repeat(40), path: "before.md" }],
        });
        expect(ambientOnlyChange).toEqual({ ok: true });

        if (process.env.UT_TDD_COMPARE_FULL_ATTRIBUTES === "1") {
          const repo = process.cwd();
          const tablePath = join(
            repo,
            "docs/governance/candidates/v4-roadmap/migration/issue2234-move-table-production-r2.json",
          );
          const table = JSON.parse(readFileSync(tablePath, "utf8")) as {
            base_commit: string;
            moves: RewriteMove[];
          };
          const paths = movedPaths(table.base_commit, table.moves);
          const batched = readBaseTreeAttributes({
            repo,
            baseCommit: table.base_commit,
            paths,
          });
          const legacy = legacyAttributeValuesForPaths(repo, table.base_commit, paths);
          expect(paths).toHaveLength(2926);
          expect([...batched.values()].flat()).toHaveLength(5852);
          expect(batched).toEqual(legacy);
        }
      } finally {
        if (priorGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = priorGlobalConfig;
        rmSync(root, { recursive: true, force: true });
        rmSync(globalHome, { recursive: true, force: true });
      }
    },
    process.env.UT_TDD_COMPARE_FULL_ATTRIBUTES === "1" ? 60 * 60 * 1000 : 30_000,
  );

  it.skipIf(process.platform !== "win32")(
    "has a Windows system-attribute positive control that disappears in the isolated check",
    () => {
      const root = mkdtempSync(join(tmpdir(), "ut-tdd-restructure-system-attrs-"));
      try {
        git(root, ["init", "--quiet"]);
        git(root, ["config", "user.name", "Fixture"]);
        git(root, ["config", "user.email", "fixture@example.invalid"]);
        writeFileSync(join(root, "x.docx"), "fixture", "utf8");
        git(root, ["add", "x.docx"]);
        git(root, ["commit", "--quiet", "-m", "base"]);
        const baseCommit = git(root, ["rev-parse", "HEAD"]).toString("ascii").trim();

        const sourceWithSystemAttributes = git(root, [
          "check-attr",
          `--source=${baseCommit}`,
          "-z",
          "diff",
          "--",
          "x.docx",
        ])
          .toString("utf8")
          .split("\0");
        const targetWithSystemAttributes = git(root, [
          "check-attr",
          `--source=${baseCommit}`,
          "-z",
          "diff",
          "--",
          "y/x.txt",
        ])
          .toString("utf8")
          .split("\0");
        expect(sourceWithSystemAttributes).toEqual(["x.docx", "diff", "astextplain", ""]);
        expect(targetWithSystemAttributes).toEqual(["y/x.txt", "diff", "unspecified", ""]);

        expect(
          checkMovedAttributes({
            repo: root,
            baseCommit,
            moves: [{ from: "x.docx", to: "y/x.txt", kind: "file" }],
            entries: [
              {
                mode: "100644",
                oid: git(root, ["rev-parse", "HEAD:x.docx"]).toString("ascii").trim(),
                path: "x.docx",
              },
            ],
          }),
        ).toEqual({ ok: true });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
