import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { listTreeFiles } from "../src/restructure/git-tree.ts";
import {
  pinnedEntryReportMatches,
  provePinnedEntryHit,
} from "../src/restructure/independent-pinned-entry.ts";
import { scanOldPaths } from "../src/restructure/independent-raw-scan.ts";
import { excludePinnedCodemodEntryHits } from "../src/restructure/pinned-codemod-entry.ts";
import { buildRestructureCommit } from "../src/restructure/reference-codemod.ts";
import { scanReferences } from "../src/restructure/reference-scan.ts";

function git(root: string, args: readonly string[], input?: Buffer): Buffer {
  return execFileSync("git", ["-C", root, ...args], { input, stdio: ["pipe", "pipe", "pipe"] });
}

describe("restructure codemod entry pin", () => {
  it("CANDIDATE-U-RCODEMOD-099: preserves only the active pin entry field", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-restructure-pin-entry-"));
    try {
      git(root, ["init", "--quiet"]);
      git(root, ["config", "user.name", "Fixture"]);
      git(root, ["config", "user.email", "fixture@example.invalid"]);
      const pinPath = "src/github/design-protection.ts";
      const otherPath = "src/github/other.ts";
      const oldEntry = "scripts/codemod-restructure-internal.mjs";
      const newEntry = "dev/scripts/codemod-restructure-internal.mjs";
      const pinSource = [
        "// 引用の前置きで UTF-8 offset をずらす",
        `const precedingReference = "${oldEntry}";`,
        "export const RESTRUCTURE_MOVE_PIN: Pin | null = {",
        '  "moveTablePath": "docs/governance/fixture-moves.json",',
        `  "moveTableSha256": "${"a".repeat(64)}",`,
        '  "handEditsPath": "docs/governance/fixture-edits.json",',
        `  "handEditsSha256": "${"b".repeat(64)}",`,
        `  "codemodEntryPath": "${oldEntry}",`,
        '  "resolutionsSha256": null,',
        "};",
        `const OTHER_PIN = { codemodEntryPath: "${oldEntry}" };`,
        `const ordinaryReference = "${oldEntry}";`,
        "",
      ].join("\n");
      mkdirSync(dirname(join(root, pinPath)), { recursive: true });
      mkdirSync(dirname(join(root, otherPath)), { recursive: true });
      mkdirSync(dirname(join(root, oldEntry)), { recursive: true });
      writeFileSync(join(root, pinPath), pinSource, "utf8");
      writeFileSync(
        join(root, otherPath),
        `const OTHER_PIN = { codemodEntryPath: "${oldEntry}" };\nconst otherReference = "${oldEntry}";\n`,
        "utf8",
      );
      writeFileSync(join(root, oldEntry), "export const fixture = true;\n", "utf8");
      git(root, ["add", "."]);
      git(root, ["commit", "--quiet", "-m", "fixture base"]);

      const baseCommit = git(root, ["rev-parse", "HEAD"]).toString("ascii").trim();
      const paths = [pinPath, otherPath, oldEntry];
      const entries = paths.map((path) => ({
        mode: "100644",
        oid: git(root, ["rev-parse", `${baseCommit}:${path}`])
          .toString("ascii")
          .trim(),
        path,
      }));
      const baseBlobs = new Map(
        entries.map((entry) => [entry.oid, git(root, ["cat-file", "blob", entry.oid])]),
      );
      const moves = [{ from: "scripts", to: "dev/scripts", kind: "dir" as const }];
      const scan = scanReferences({ repo: root, baseCommit, moves });
      const result = buildRestructureCommit({
        repo: root,
        baseCommit,
        codemodCommit: baseCommit,
        moveTablePath: "docs/governance/fixture-moves.json",
        moveTableSha256: "a".repeat(64),
        moves,
        baseEntries: entries,
        baseBlobs,
        hits: scan.hits,
        counts: scan.summary,
        resolutionTables: [],
        normalizePath: (path) => path.toLowerCase(),
        commitMessage: "pin entry preservation",
      });

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(JSON.stringify(result.report));
      expect(result.report.excluded).toEqual([
        expect.objectContaining({
          file: pinPath,
          text: "scripts",
          replacement: "scripts",
          kind: "excluded_pinned",
        }),
      ]);
      expect(git(root, ["show", `${result.commitOid}:${pinPath}`]).toString("utf8")).toContain(
        `precedingReference = "${newEntry}"`,
      );
      expect(git(root, ["show", `${result.commitOid}:${pinPath}`]).toString("utf8")).toContain(
        `"codemodEntryPath": "${oldEntry}"`,
      );
      expect(git(root, ["show", `${result.commitOid}:${pinPath}`]).toString("utf8")).toContain(
        `OTHER_PIN = { codemodEntryPath: "${newEntry}" }`,
      );
      expect(git(root, ["show", `${result.commitOid}:${pinPath}`]).toString("utf8")).toContain(
        `ordinaryReference = "${newEntry}"`,
      );
      expect(git(root, ["show", `${result.commitOid}:${otherPath}`]).toString("utf8")).toContain(
        `OTHER_PIN = { codemodEntryPath: "${newEntry}" }`,
      );
      expect(git(root, ["show", `${result.commitOid}:${otherPath}`]).toString("utf8")).toContain(
        `otherReference = "${newEntry}"`,
      );
      expect(git(root, ["cat-file", "-e", `${result.commitOid}:${newEntry}`])).toBeDefined();
      const sourcePin = listTreeFiles(root, baseCommit).find((entry) => entry.path === pinPath);
      const headPin = listTreeFiles(root, result.commitOid).find((entry) => entry.path === pinPath);
      if (!sourcePin || !headPin) throw new Error("pin blob is missing from fixture tree");
      const proof = provePinnedEntryHit({
        source: new Map([[pinPath, sourcePin]]),
        head: new Map([[pinPath, headPin]]),
        blobs: new Map([
          [sourcePin.oid, git(root, ["cat-file", "blob", sourcePin.oid])],
          [headPin.oid, git(root, ["cat-file", "blob", headPin.oid])],
        ]),
        moves,
        reportPins: result.report.excluded,
        urls: { slugs: new Set(["unison-ai-product/ut-tdd_agent-harness"]) },
      });
      expect(proof?.value).toBe(oldEntry);
      expect(
        pinnedEntryReportMatches({
          sourceEntry: sourcePin,
          sourceBytes: git(root, ["cat-file", "blob", sourcePin.oid]),
          moves,
          reportPins: result.report.excluded,
        }),
      ).toBe(true);
      const pinReport = result.report.excluded[0];
      if (!pinReport) throw new Error("producer omitted pinned entry report row");
      expect(
        pinnedEntryReportMatches({
          sourceEntry: sourcePin,
          sourceBytes: git(root, ["cat-file", "blob", sourcePin.oid]),
          moves,
          reportPins: [{ ...pinReport, offset: pinReport.offset + 1, end: pinReport.end + 1 }],
        }),
      ).toBe(false);
      const raw = scanOldPaths(git(root, ["cat-file", "blob", headPin.oid]), moves, {
        slugs: new Set(["unison-ai-product/ut-tdd_agent-harness"]),
      });
      expect(raw.filter((hit) => hit.offset !== proof?.start)).toHaveLength(0);
      const headBytes = git(root, ["cat-file", "blob", headPin.oid]);
      const changedHead = Buffer.from(
        headBytes
          .toString("utf8")
          .replace(`"codemodEntryPath": "${oldEntry}"`, `"codemodEntryPath": "${newEntry}"`),
      );
      const duplicateHead = Buffer.concat([
        headBytes,
        Buffer.from(`\nexport const RESTRUCTURE_MOVE_PIN = { codemodEntryPath: "${oldEntry}" };\n`),
      ]);
      for (const bytes of [changedHead, duplicateHead]) {
        const altered = { ...headPin, oid: "d".repeat(40) };
        expect(
          provePinnedEntryHit({
            source: new Map([[pinPath, sourcePin]]),
            head: new Map([[pinPath, altered]]),
            blobs: new Map([
              [sourcePin.oid, git(root, ["cat-file", "blob", sourcePin.oid])],
              [altered.oid, bytes],
            ]),
            moves,
            reportPins: result.report.excluded,
            urls: { slugs: new Set(["unison-ai-product/ut-tdd_agent-harness"]) },
          }),
        ).toBeNull();
      }
      expect(
        pinnedEntryReportMatches({
          sourceEntry: sourcePin,
          sourceBytes: git(root, ["cat-file", "blob", sourcePin.oid]),
          moves,
          reportPins: [],
        }),
      ).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-U-RCODEMOD-100: a null pin leaves ordinary entry references rewriteable", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-restructure-null-pin-"));
    try {
      git(root, ["init", "--quiet"]);
      git(root, ["config", "user.name", "Fixture"]);
      git(root, ["config", "user.email", "fixture@example.invalid"]);
      const pinPath = "src/github/design-protection.ts";
      const oldEntry = "scripts/codemod-restructure-internal.mjs";
      mkdirSync(dirname(join(root, pinPath)), { recursive: true });
      mkdirSync(dirname(join(root, oldEntry)), { recursive: true });
      writeFileSync(
        join(root, pinPath),
        `export const RESTRUCTURE_MOVE_PIN: Pin | null = null;\nconst ordinary = "${oldEntry}";\n`,
        "utf8",
      );
      writeFileSync(join(root, oldEntry), "export const fixture = true;\n", "utf8");
      git(root, ["add", "."]);
      git(root, ["commit", "--quiet", "-m", "fixture null pin"]);

      const baseCommit = git(root, ["rev-parse", "HEAD"]).toString("ascii").trim();
      const paths = [pinPath, oldEntry];
      const entries = paths.map((path) => ({
        mode: "100644",
        oid: git(root, ["rev-parse", `${baseCommit}:${path}`])
          .toString("ascii")
          .trim(),
        path,
      }));
      const baseBlobs = new Map(
        entries.map((entry) => [entry.oid, git(root, ["cat-file", "blob", entry.oid])]),
      );
      const moves = [{ from: "scripts", to: "dev/scripts", kind: "dir" as const }];
      const scan = scanReferences({ repo: root, baseCommit, moves });
      const result = buildRestructureCommit({
        repo: root,
        baseCommit,
        codemodCommit: baseCommit,
        moveTablePath: "docs/governance/fixture-moves.json",
        moveTableSha256: "b".repeat(64),
        moves,
        baseEntries: entries,
        baseBlobs,
        hits: scan.hits,
        counts: scan.summary,
        resolutionTables: [],
        normalizePath: (path) => path.toLowerCase(),
        commitMessage: "null pin ordinary rewrite",
      });

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(JSON.stringify(result.report));
      expect(result.report.excluded).toEqual([]);
      const sourcePin = listTreeFiles(root, baseCommit).find((entry) => entry.path === pinPath);
      const headPin = listTreeFiles(root, result.commitOid).find((entry) => entry.path === pinPath);
      if (!sourcePin || !headPin) throw new Error("pin blob is missing from fixture tree");
      expect(
        provePinnedEntryHit({
          source: new Map([[pinPath, sourcePin]]),
          head: new Map([[pinPath, headPin]]),
          blobs: new Map([
            [sourcePin.oid, git(root, ["cat-file", "blob", sourcePin.oid])],
            [headPin.oid, git(root, ["cat-file", "blob", headPin.oid])],
          ]),
          moves,
          reportPins: [],
          urls: { slugs: new Set(["unison-ai-product/ut-tdd_agent-harness"]) },
        }),
      ).toBeNull();
      expect(git(root, ["show", `${result.commitOid}:${pinPath}`]).toString("utf8")).toContain(
        `ordinary = "dev/scripts/codemod-restructure-internal.mjs"`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("malformed active pin shapes", () => {
  it("do not authorize a producer exemption", () => {
    const path = "src/github/design-protection.ts";
    const oldEntry = "scripts/codemod-restructure-internal.mjs";
    const valid = [
      `const ordinary = "${oldEntry}";`,
      "export const RESTRUCTURE_MOVE_PIN: Pin | null = {",
      '  "moveTablePath": "docs/moves.json",',
      `  "moveTableSha256": "${"a".repeat(64)}",`,
      '  "handEditsPath": "docs/edits.json",',
      `  "handEditsSha256": "${"b".repeat(64)}",`,
      `  "codemodEntryPath": "${oldEntry}",`,
      '  "resolutionsSha256": null,',
      "};",
    ].join("\n");
    const malformed = [
      valid.replace("export const", "export let"),
      valid.replace(`"codemodEntryPath": "${oldEntry}"`, `"codemodEntryPath": '${oldEntry}'`),
      valid.replace('  "codemodEntryPath":', '  ["codemodEntryPath"]:'),
      valid.replace(`  "handEditsPath": "docs/edits.json",\n`, ""),
      valid.replace("export const RESTRUCTURE_MOVE_PIN", "const RESTRUCTURE_MOVE_PIN"),
      valid.replace('  "moveTablePath":', '  ...otherPin,\n  "moveTablePath":'),
      valid.replaceAll(oldEntry, "scriptsX/codemod-restructure-internal.mjs"),
    ];
    const oid = "c".repeat(40);
    const entry = {
      mode: "100644",
      type: "blob",
      oid,
      path,
      pathBytes: Buffer.from(path, "utf8"),
    };
    for (const source of malformed) {
      const fieldAt = source.indexOf("codemodEntryPath");
      const textAt = source.indexOf(oldEntry, fieldAt >= 0 ? fieldAt : 0);
      const offset = Buffer.byteLength(source.slice(0, textAt), "utf8");
      const bytes = Buffer.from(source, "utf8");
      const report = [
        {
          file: path,
          blob: oid,
          offset,
          end: offset + Buffer.byteLength("scripts", "utf8"),
          text: "scripts",
          kind: "excluded_pinned",
          replacement: "scripts",
        },
      ];
      expect(
        excludePinnedCodemodEntryHits({
          entries: [entry],
          blobs: new Map([[oid, bytes]]),
          hits: [
            {
              file: path,
              blob: oid,
              offset,
              end: offset + Buffer.byteLength("scripts", "utf8"),
              kind: "path",
              from: "scripts",
              text: "scripts",
            },
          ],
        }).excludedCount,
      ).toBe(0);
      expect(
        provePinnedEntryHit({
          source: new Map([[path, entry]]),
          head: new Map([[path, entry]]),
          blobs: new Map([[oid, bytes]]),
          moves: [{ from: "scripts", to: "dev/scripts", kind: "dir" }],
          reportPins: report,
          urls: { slugs: new Set(["unison-ai-product/ut-tdd_agent-harness"]) },
        }),
      ).toBeNull();
    }
    const activeOffset = Buffer.byteLength(
      valid.slice(0, valid.indexOf(oldEntry, valid.indexOf("codemodEntryPath"))),
      "utf8",
    );
    const firstHit = {
      file: path,
      blob: oid,
      offset: activeOffset,
      end: activeOffset + Buffer.byteLength("scripts", "utf8"),
      kind: "path",
      from: "scripts",
      text: "scripts",
    };
    const secondHit = {
      ...firstHit,
      offset: activeOffset + Buffer.byteLength("scripts/", "utf8"),
      end: activeOffset + Buffer.byteLength("scripts/codemod", "utf8"),
      from: "codemod",
      text: "codemod",
    };
    const overlapOid = "d".repeat(40);
    expect(
      excludePinnedCodemodEntryHits({
        entries: [{ ...entry, oid: overlapOid }],
        blobs: new Map([[overlapOid, Buffer.from(valid, "utf8")]]),
        hits: [
          { ...firstHit, blob: overlapOid },
          { ...secondHit, blob: overlapOid },
        ],
      }).excludedCount,
    ).toBe(0);
  });
});
