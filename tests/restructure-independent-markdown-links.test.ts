import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkMarkdownLinkDiff,
  type MarkdownLinkMove,
} from "../src/restructure/markdown-link-check.ts";

const roots: string[] = [];

function git(root: string, args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trim();
}

function put(root: string, path: string, text: string): void {
  const absolute = join(root, ...path.split("/"));
  mkdirSync(resolve(absolute, ".."), { recursive: true });
  writeFileSync(absolute, text, "utf8");
}

function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-2238-link-check-"));
  roots.push(root);
  git(root, ["init", "--quiet"]);
  git(root, ["config", "user.name", "UT-TDD fixture"]);
  git(root, ["config", "user.email", "fixture@example.invalid"]);
  return root;
}

function commit(root: string, message: string): string {
  git(root, ["add", "--all"]);
  git(root, ["commit", "--quiet", "-m", message]);
  return git(root, ["rev-parse", "HEAD"]);
}

const moves: readonly MarkdownLinkMove[] = [
  { from: "docs/guide.md", to: "dev/guide.md", kind: "file" },
  { from: "docs/archive/plans", to: "dev/docs/archive/plans", kind: "dir" },
];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("independent Markdown relative link check", () => {
  it("accepts repository-root directory links but does not accept a file with a trailing slash", () => {
    const root = makeRepo();
    put(root, "README.md", "[root](./)\n[file](README.md/)\n");
    const head = commit(root, "root directory link");

    const result = checkMarkdownLinkDiff({ repoRoot: root, baseCommit: head, head, moves: [] });
    expect(result.baselineBroken).toEqual([{ sourcePath: "README.md", targetPath: "README.md/" }]);
    expect(result.headBroken).toEqual(result.baselineBroken);
    expect(result.introduced).toEqual([]);
  });

  it("reports introduced HTML href, HTML src, and Markdown image destinations independently", () => {
    const root = makeRepo();
    put(root, "README.md", "baseline\n");
    const baseCommit = commit(root, "base without links");
    put(
      root,
      "README.md",
      [
        '<a href="href-missing.html">link</a>',
        '<img src="src-missing.png">',
        "",
        "![image](markdown-image-missing.png)",
      ].join("\n"),
    );
    const head = commit(root, "head with introduced links");

    const result = checkMarkdownLinkDiff({ repoRoot: root, baseCommit, head, moves: [] });
    expect(result.baselineBroken).toEqual([]);
    expect(result.headBroken).toEqual([
      { sourcePath: "README.md", targetPath: "href-missing.html" },
      { sourcePath: "README.md", targetPath: "markdown-image-missing.png" },
      { sourcePath: "README.md", targetPath: "src-missing.png" },
    ]);
    expect(result.introduced).toEqual(result.headBroken);
  });

  it("distinguishes old broken links from new ones using raw commit trees and Table A identities", () => {
    const root = makeRepo();
    put(
      root,
      "docs/guide.md",
      [
        "[old missing](missing.md)",
        "[archive missing](archive/plans/missing.md)",
        "[query and fragment](target.md?raw=1#section)",
        "[space](files/with%20space.md#part)",
        "[directory](directory/)",
        "[external](https://example.invalid/page.md)",
        "[protocol relative](//example.invalid/page.md)",
        "[root relative](/docs/target.md)",
        "[case mismatch](Target.md)",
        "[used reference][target]",
        "[used missing reference][missing-ref]",
        "",
        "[missing-ref]: definition-missing.md",
        "[unused definition]: unused-missing.md",
        "[target]: target.md?x=1#anchor",
        "",
        "| table |",
        "| --- |",
        "| [table link](table-missing.md) |",
        "",
        "- [list link](list-missing.md)",
        "`[inline code](inline-code-missing.md)`",
        "```md",
        "[fenced code](fenced-code-missing.md)",
        "```",
        "<a href=\"target.md#html\" src='target.md?asset=1' data-href='ignored.md'>ok</a>",
        "<!-- <a href='comment-ignored.md'> -->",
        "<!-- adjacent comment --><a href='comment-adjacent-missing.md'>ok</a>",
        "<a<!-- fake comment --> href='comment-concatenated.md'>not a link</a>",
        "[anchor only](#here)",
      ].join("\n"),
    );
    put(root, "docs/target.md", "target\n");
    put(root, "docs/files/with space.md", "space\n");
    put(root, "docs/directory/index.md", "directory\n");
    put(root, "docs/archive/plans/old.md", "[archived missing](lost.md)\n");
    const baseCommit = commit(root, "base");

    put(
      root,
      "dev/guide.md",
      [
        "[old missing](../docs/missing.md)",
        "[archive missing](docs/archive/plans/missing.md)",
        "[query and fragment](../docs/target.md?raw=1#section)",
        "[space](../docs/files/with%20space.md#part)",
        "[directory](../docs/directory/)",
        "[external](https://example.invalid/page.md)",
        "[protocol relative](//example.invalid/page.md)",
        "[root relative](/docs/target.md)",
        "[case mismatch](../docs/Target.md)",
        "[used reference][target]",
        "[used missing reference][missing-ref]",
        "",
        "[missing-ref]: ../docs/definition-missing.md",
        "[unused definition]: ../docs/unused-missing.md",
        "[target]: ../docs/target.md?x=1#anchor",
        "",
        "| table |",
        "| --- |",
        "| [table link](../docs/table-missing.md) |",
        "",
        "- [list link](../docs/list-missing.md)",
        "`[inline code](inline-code-missing.md)`",
        "```md",
        "[fenced code](fenced-code-missing.md)",
        "```",
        "<a href=\"../docs/target.md#html\" src='../docs/target.md?asset=1' data-href='ignored.md'>ok</a>",
        "<!-- <a href='comment-ignored.md'> -->",
        "<!-- adjacent comment --><a href='../docs/comment-adjacent-missing.md'>ok</a>",
        "<a<!-- fake comment --> href='comment-concatenated.md'>not a link</a>",
        "[anchor only](#here)",
        "[new missing](../docs/new-missing.md)",
      ].join("\n"),
    );
    rmSync(join(root, "docs/guide.md"));
    rmSync(join(root, "docs/archive/plans/old.md"));
    put(root, "dev/docs/archive/plans/old.md", "[archived missing](lost.md)\n");
    put(root, "dev/docs/archive/plans/new-file.md", "[new archive path](new-target.md)\n");
    const head = commit(root, "head");

    const result = checkMarkdownLinkDiff({ repoRoot: root, baseCommit, head, moves });
    expect(result.ok).toBe(false);
    expect(result.baselineBroken).toEqual([
      { sourcePath: "docs/guide.md", targetPath: "docs/Target.md" },
      { sourcePath: "docs/guide.md", targetPath: "docs/archive/plans/missing.md" },
      { sourcePath: "docs/guide.md", targetPath: "docs/comment-adjacent-missing.md" },
      { sourcePath: "docs/guide.md", targetPath: "docs/definition-missing.md" },
      { sourcePath: "docs/guide.md", targetPath: "docs/list-missing.md" },
      { sourcePath: "docs/guide.md", targetPath: "docs/missing.md" },
      { sourcePath: "docs/guide.md", targetPath: "docs/table-missing.md" },
    ]);
    expect(result.headBroken).toEqual([
      {
        sourcePath: "dev/docs/archive/plans/new-file.md",
        targetPath: "dev/docs/archive/plans/new-target.md",
      },
      { sourcePath: "docs/guide.md", targetPath: "docs/Target.md" },
      { sourcePath: "docs/guide.md", targetPath: "docs/archive/plans/missing.md" },
      { sourcePath: "docs/guide.md", targetPath: "docs/comment-adjacent-missing.md" },
      { sourcePath: "docs/guide.md", targetPath: "docs/definition-missing.md" },
      { sourcePath: "docs/guide.md", targetPath: "docs/list-missing.md" },
      { sourcePath: "docs/guide.md", targetPath: "docs/missing.md" },
      { sourcePath: "docs/guide.md", targetPath: "docs/new-missing.md" },
      { sourcePath: "docs/guide.md", targetPath: "docs/table-missing.md" },
    ]);
    expect(result.introduced).toEqual([
      {
        sourcePath: "dev/docs/archive/plans/new-file.md",
        targetPath: "dev/docs/archive/plans/new-target.md",
      },
      { sourcePath: "docs/guide.md", targetPath: "docs/new-missing.md" },
    ]);
  });

  it("returns byte-stable diagnostics for repeated runs and maps moved archive exclusions only by source identity", () => {
    const root = makeRepo();
    put(root, "docs/archive/plans/old.md", "[old](missing.md)\n");
    const baseCommit = commit(root, "base");
    rmSync(join(root, "docs/archive/plans/old.md"));
    put(root, "dev/docs/archive/plans/old.md", "[old](missing.md)\n");
    put(root, "docs/archive/plans/new-root.md", "[new root](missing.md)\n");
    put(root, "dev/docs/archive/plans/new-moved-root.md", "[new destination](missing.md)\n");
    const head = commit(root, "head");
    const archiveMove = [
      { from: "docs/archive/plans", to: "dev/docs/archive/plans", kind: "dir" },
    ] as const;
    const first = checkMarkdownLinkDiff({ repoRoot: root, baseCommit, head, moves: archiveMove });
    const second = checkMarkdownLinkDiff({ repoRoot: root, baseCommit, head, moves: archiveMove });
    expect(first).toEqual(second);
    expect(first.baselineBroken).toEqual([]);
    expect(first.headBroken).toEqual([
      {
        sourcePath: "dev/docs/archive/plans/new-moved-root.md",
        targetPath: "dev/docs/archive/plans/missing.md",
      },
    ]);
    expect(first.ok).toBe(false);
    const tree = git(root, ["rev-parse", "HEAD^{tree}"]);
    expect(() =>
      checkMarkdownLinkDiff({ repoRoot: root, baseCommit: tree, head, moves: archiveMove }),
    ).toThrow("input SHA must identify a commit object");
  });

  it("loads Table A from B with its base bound to T0 and accepts exact head H parented by B", () => {
    const root = makeRepo();
    put(root, "docs/guide.md", "[old missing](missing.md)\n");
    put(root, "docs/missing-target.md", "present\n");
    const baseCommit = commit(root, "T0");
    git(root, ["update-ref", "refs/remotes/origin/main", baseCommit]);

    const moveTablePath =
      "docs/governance/candidates/v4-roadmap/migration/issue2238-move-table-smoke.json";
    const tableBytes = `${JSON.stringify({
      schema_version: 1,
      base_commit: baseCommit,
      moves: [{ from: "docs/guide.md", to: "dev/guide.md", kind: "file" }],
    })}\n`;
    put(root, moveTablePath, tableBytes);
    const codemodCommit = commit(root, "B: add Table A bound to T0");
    expect(codemodCommit).not.toBe(baseCommit);

    rmSync(join(root, "docs/guide.md"));
    put(root, "dev/guide.md", "[old missing](../docs/missing.md)\n");
    const head = commit(root, "H: moved Markdown with same broken edge");
    expect(git(root, ["rev-parse", "HEAD^"])).toBe(codemodCommit);

    const command = resolve(process.cwd(), "src/restructure/markdown-link-check-command.ts");
    const malformed = spawnSync(process.execPath, [command, "--base-commit", baseCommit], {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
    });
    expect(malformed.status).toBe(2);
    expect(malformed.stdout).toBe("");
    expect(malformed.stderr).toContain("required arguments:");

    const output = execFileSync(
      process.execPath,
      [
        command,
        "--base-commit",
        baseCommit,
        "--exact-head",
        head,
        "--codemod-commit",
        codemodCommit,
        "--move-table",
        moveTablePath,
        "--move-table-sha256",
        createHash("sha256").update(tableBytes).digest("hex"),
      ],
      { cwd: root, encoding: "utf8", windowsHide: true },
    );
    const result = JSON.parse(output) as ReturnType<typeof checkMarkdownLinkDiff>;
    expect(result.baseCommit).toBe(baseCommit);
    expect(result.head).toBe(head);
    expect(result.baselineBroken).toEqual([
      { sourcePath: "docs/guide.md", targetPath: "docs/missing.md" },
    ]);
    expect(result.headBroken).toEqual(result.baselineBroken);
    expect(result.introduced).toEqual([]);
    expect(result.ok).toBe(true);
  });
});
