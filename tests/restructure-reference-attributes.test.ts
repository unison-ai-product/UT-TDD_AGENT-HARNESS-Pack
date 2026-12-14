import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkMovedAttributes } from "../src/restructure/reference-attributes.ts";

function git(root: string, args: readonly string[]): Buffer {
  return execFileSync("git", ["-C", root, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("base-tree attribute isolation", () => {
  it("detects committed attribute changes and ignores working-tree, info, global, and system attributes", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-restructure-attrs-"));
    const globalHome = mkdtempSync(join(tmpdir(), "ut-tdd-restructure-global-"));
    const priorGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
    try {
      git(root, ["init", "--quiet"]);
      git(root, ["config", "user.name", "Fixture"]);
      git(root, ["config", "user.email", "fixture@example.invalid"]);
      writeFileSync(join(root, ".gitattributes"), "x.ps1 text eol=crlf\n", "utf8");
      writeFileSync(join(root, "x.ps1"), "old\n", "utf8");
      git(root, ["add", ".gitattributes", "x.ps1"]);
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

      const committedChange = checkMovedAttributes({
        repo: root,
        baseCommit,
        moves: [{ from: "x.ps1", to: "x.md", kind: "file" }],
        entries: [{ mode: "100644", oid: "a".repeat(40), path: "x.ps1" }],
      });
      expect(committedChange).toEqual({
        ok: false,
        reason: "attribute_change",
        paths: ["x.ps1", "x.md"],
      });

      const ambientOnlyChange = checkMovedAttributes({
        repo: root,
        baseCommit,
        moves: [{ from: "before.md", to: "after.md", kind: "file" }],
        entries: [{ mode: "100644", oid: "b".repeat(40), path: "before.md" }],
      });
      expect(ambientOnlyChange).toEqual({ ok: true });
    } finally {
      if (priorGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = priorGlobalConfig;
      rmSync(root, { recursive: true, force: true });
      rmSync(globalHome, { recursive: true, force: true });
    }
  });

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
