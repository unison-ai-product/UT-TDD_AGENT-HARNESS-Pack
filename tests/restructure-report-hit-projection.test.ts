import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildRestructureCommit } from "../src/restructure/reference-codemod.ts";
import { projectReferenceHit } from "../src/restructure/reference-report-hit.ts";
import { planReferenceRewrites } from "../src/restructure/reference-rewrite.ts";
import { scanReferences } from "../src/restructure/reference-scan.ts";

function git(root: string, args: readonly string[]): Buffer {
  return execFileSync("git", ["-C", root, ...args], { stdio: ["ignore", "pipe", "pipe"] });
}

describe("restructure report hit projection", () => {
  let root = "";

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "ut-tdd-restructure-hit-projection-"));
    git(root, ["init", "--quiet"]);
    git(root, ["config", "user.name", "Fixture"]);
    git(root, ["config", "user.email", "fixture@example.invalid"]);
    mkdirSync(join(root, "old"), { recursive: true });
    writeFileSync(join(root, "old", "item.md"), "source\n", "utf8");
    writeFileSync(join(root, "index.md"), "[item](old/item.md)\n", "utf8");
    git(root, ["add", "old/item.md", "index.md"]);
    git(root, ["commit", "--quiet", "-m", "report hit projection fixture"]);
  });

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("projects a real scanned occurrence with the actual planned replacement only", () => {
    const baseCommit = git(root, ["rev-parse", "HEAD"]).toString("ascii").trim();
    const moves = [{ from: "old", to: "new", kind: "dir" as const }];
    const scan = scanReferences({ repo: root, baseCommit, moves });
    expect(scan.hits).toHaveLength(1);

    const rewritePlan = planReferenceRewrites({ hits: scan.hits, moves, resolutions: [] });
    expect(rewritePlan.ok).toBe(true);
    if (!rewritePlan.ok) throw new Error(JSON.stringify(rewritePlan));
    expect(rewritePlan.edits).toHaveLength(1);

    const hit = scan.hits[0];
    const edit = rewritePlan.edits[0];
    if (!hit || !edit) throw new Error("expected one scanned hit and one rewrite");
    const projected = projectReferenceHit(hit, edit);
    expect(projected).toEqual({
      file: hit.file,
      blob: hit.blob,
      offset: hit.offset,
      end: hit.end,
      text: hit.text,
      replacement: "new/item.md",
      kind: hit.kind,
      from: hit.from,
      resolvedPath: hit.resolvedPath,
    });
    expect(Object.keys(projectReferenceHit(hit, edit)).sort()).toEqual(
      [
        "blob",
        "end",
        "file",
        "from",
        "kind",
        "offset",
        "replacement",
        "resolvedPath",
        "text",
      ].sort(),
    );
    expect(() => projectReferenceHit(hit, { ...edit, offset: edit.offset + 1 })).toThrow(
      "rewrite does not identify the scanned occurrence",
    );
    expect(() => projectReferenceHit(hit, { ...edit, blob: "0".repeat(40) })).toThrow(
      "rewrite does not identify the scanned occurrence",
    );

    const oldOid = git(root, ["rev-parse", `${baseCommit}:old/item.md`])
      .toString("ascii")
      .trim();
    const indexOid = git(root, ["rev-parse", `${baseCommit}:index.md`])
      .toString("ascii")
      .trim();
    const result = buildRestructureCommit({
      repo: root,
      baseCommit,
      codemodCommit: baseCommit,
      moveTablePath: "docs/governance/candidates/v4-roadmap/migration/report-hit-fixture.json",
      moveTableSha256: "a".repeat(64),
      moves,
      baseEntries: [
        { mode: "100644", oid: oldOid, path: "old/item.md" },
        { mode: "100644", oid: indexOid, path: "index.md" },
      ],
      baseBlobs: new Map([
        [oldOid, git(root, ["cat-file", "blob", oldOid])],
        [indexOid, git(root, ["cat-file", "blob", indexOid])],
      ]),
      hits: scan.hits,
      counts: scan.summary,
      resolutionTables: [],
      normalizePath: (path) => path.toLowerCase(),
      commitMessage: "report hit projection fixture",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(JSON.stringify(result.report));
    expect(git(root, ["show", `${result.commitOid}:index.md`]).toString("utf8")).toBe(
      "[item](new/item.md)\n",
    );
    expect(result.report.hits).toEqual([projected]);
  });
});
