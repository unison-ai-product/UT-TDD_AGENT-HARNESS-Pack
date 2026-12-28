import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decodeReport } from "../src/restructure/independent-report-schema.ts";
import {
  buildRestructureCommit,
  type ReferenceCodemodReport,
} from "../src/restructure/reference-codemod.ts";
import { scanReferences } from "../src/restructure/reference-scan.ts";

function git(root: string, args: readonly string[]): Buffer {
  return execFileSync("git", ["-C", root, ...args], { stdio: ["ignore", "pipe", "pipe"] });
}
describe("issue #2237 producer-to-decoder report contract", () => {
  let root = "";
  let report!: ReferenceCodemodReport;
  let decoded: unknown;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "ut-tdd-restructure-report-contract-"));
    git(root, ["init", "--quiet"]);
    git(root, ["config", "user.name", "Fixture"]);
    git(root, ["config", "user.email", "fixture@example.invalid"]);
    mkdirSync(join(root, "old"), { recursive: true });
    writeFileSync(join(root, "old", "item.md"), "synthetic source\n", "utf8");
    writeFileSync(join(root, "index.md"), "[item](old/item.md)\n", "utf8");
    git(root, ["add", "old/item.md", "index.md"]);
    git(root, ["commit", "--quiet", "-m", "report contract fixture"]);

    const baseCommit = git(root, ["rev-parse", "HEAD"]).toString("ascii").trim();
    const blobOid = git(root, ["rev-parse", "HEAD:old/item.md"]).toString("ascii").trim();
    const blob = git(root, ["cat-file", "blob", blobOid]);
    const indexOid = git(root, ["rev-parse", "HEAD:index.md"]).toString("ascii").trim();
    const indexBlob = git(root, ["cat-file", "blob", indexOid]);
    const moves = [{ from: "old", to: "new", kind: "dir" as const }];
    const scan = scanReferences({ repo: root, baseCommit, moves });
    expect(scan.hits.length).toBeGreaterThan(0);
    const result = buildRestructureCommit({
      repo: root,
      baseCommit,
      codemodCommit: baseCommit,
      moveTablePath:
        "docs/governance/candidates/v4-roadmap/migration/issue2234-move-table-production-r2.json",
      moveTableSha256: "a".repeat(64),
      moves,
      baseEntries: [
        { mode: "100644", oid: blobOid, path: "old/item.md" },
        { mode: "100644", oid: indexOid, path: "index.md" },
      ],
      baseBlobs: new Map([
        [blobOid, blob],
        [indexOid, indexBlob],
      ]),
      hits: scan.hits,
      counts: scan.summary,
      resolutionTables: [],
      normalizePath: (path) => path.toLowerCase(),
      commitMessage: "codemod report contract fixture",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error(`producer did not create an exact head: ${JSON.stringify(result.report)}`);
    }
    expect(
      git(root, ["rev-parse", `${result.commitOid}^{tree}`])
        .toString("ascii")
        .trim(),
    ).toBe(result.treeOid);
    expect(result.report.tree_oid).toBe(result.treeOid);
    expect(git(root, ["show", `${result.commitOid}:index.md`]).toString("utf8")).toBe(
      "[item](new/item.md)\n",
    );

    report = result.report;
    decoded = decodeReport(report);
  });

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("#2237 producer report is accepted by the independent decoder", () => {
    expect(decoded).not.toBeNull();
    expect(decoded).not.toBeUndefined();
    expect(decoded).toMatchObject({
      baseCommit: report.base_commit,
      codemodCommit: report.codemod_commit,
      treeOid: report.tree_oid,
      classes: expect.arrayContaining([
        expect.objectContaining({ name: "literal_anchored" }),
        expect.objectContaining({ name: "prose_bare" }),
      ]),
    });
  });
});
