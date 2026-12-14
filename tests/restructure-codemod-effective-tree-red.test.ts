import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { writeRepoFile } from "./support/design-protection-restructure-fixture.ts";
import { makeMoveFixture } from "./support/design-protection-restructure-move-fixture.ts";
import { gitTextRaw as git } from "./support/git.ts";
import { removeTestTree } from "./support/temp-tree.ts";

function runCodemod(
  fixture: ReturnType<typeof makeMoveFixture>,
  reportPath: string,
  extraArgs: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
) {
  return spawnSync(
    process.execPath,
    [
      `${process.cwd()}/scripts/codemod-restructure.mjs`,
      "--base-commit",
      fixture.original,
      "--move-table",
      fixture.moveTablePath,
      "--move-table-sha256",
      fixture.moveTableSha256,
      "--codemod-commit",
      fixture.base,
      "--report-file",
      reportPath,
      ...extraArgs,
    ],
    { cwd: fixture.root, encoding: "utf8", windowsHide: true, env },
  );
}

function runInternal(
  fixture: ReturnType<typeof makeMoveFixture>,
  effectiveTree: string | null,
  reportPath: string,
) {
  const entry = resolve("scripts/codemod-restructure.mjs");
  const args = [
    "--base-commit",
    fixture.original,
    "--move-table",
    fixture.moveTablePath,
    "--move-table-sha256",
    fixture.moveTableSha256,
    "--codemod-commit",
    fixture.base,
    "--report-file",
    reportPath,
  ];
  const script = effectiveTree
    ? `import {pathToFileURL} from "node:url"; const m=await import(pathToFileURL(process.env.UT_TDD_CODEMOD_ENTRY).href); const r=m.runCodemodWithEffectiveTree(JSON.parse(process.env.UT_TDD_CODEMOD_ARGS),process.env.UT_TDD_EFFECTIVE_TREE); process.stdout.write(JSON.stringify(r));`
    : `import {pathToFileURL} from "node:url"; const m=await import(pathToFileURL(process.env.UT_TDD_CODEMOD_ENTRY).href); const r=m.runCodemod(JSON.parse(process.env.UT_TDD_CODEMOD_ARGS)); process.stdout.write(JSON.stringify(r));`;
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: fixture.root,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_OBJECT_DIRECTORY: join(fixture.root, ".git", "objects"),
      UT_TDD_CODEMOD_ENTRY: entry,
      UT_TDD_CODEMOD_ARGS: JSON.stringify(args),
      UT_TDD_EFFECTIVE_TREE: effectiveTree ?? "",
    },
  });
}

describe("issue #2344 effective-tree codemod Red oracles", () => {
  it("CANDIDATE-U-RCODEMOD-051(a): public CLI rejects --effective-tree with valid baseline inputs", () => {
    const fixture = makeMoveFixture({ protectedMove: true });
    const baselineReport = `${fixture.root}/baseline-report.json`;
    const attemptedReport = `${fixture.root}/attempted-report.json`;
    try {
      const headBefore = git(fixture.root, "rev-parse", "HEAD");
      const baseline = runCodemod(fixture, baselineReport);
      expect(baseline.status).toBe(0);
      expect(baseline.stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
      expect(JSON.parse(readFileSync(baselineReport, "utf8"))).not.toHaveProperty("effective_tree");

      const attempted = runCodemod(fixture, attemptedReport, ["--effective-tree", "b".repeat(40)]);
      expect(attempted.status).toBe(2);
      expect(attempted.stdout.trim()).toBe("");
      expect(attempted.stderr.trim()).toBe("");
      expect(JSON.parse(readFileSync(attemptedReport, "utf8"))).toMatchObject({
        stop_reasons: [{ reason: "input_missing", detail: "unknown argument: --effective-tree" }],
      });
      expect(git(fixture.root, "rev-parse", "HEAD")).toBe(headBefore);
    } finally {
      removeTestTree(fixture.root);
    }
  }, 120_000);

  it("CANDIDATE-U-RCODEMOD-051(b): aliases are rejected and an environment value is ignored", () => {
    const fixture = makeMoveFixture({ protectedMove: true });
    const baselineReport = `${fixture.root}/baseline-report.json`;
    const envReport = `${fixture.root}/env-report.json`;
    const aliasReport = `${fixture.root}/alias-report.json`;
    try {
      const headBefore = git(fixture.root, "rev-parse", "HEAD");
      const baseline = runCodemod(fixture, baselineReport);
      expect(baseline.status).toBe(0);
      const envRun = runCodemod(fixture, envReport, [], {
        ...process.env,
        UT_TDD_RESTRUCTURE_EFFECTIVE_TREE: "b".repeat(40),
      });
      expect(envRun.status).toBe(0);
      expect(JSON.parse(readFileSync(envReport, "utf8"))).toEqual(
        JSON.parse(readFileSync(baselineReport, "utf8")),
      );

      const alias = runCodemod(fixture, aliasReport, ["--tree", "b".repeat(40)]);
      expect(alias.status).toBe(2);
      expect(alias.stdout.trim()).toBe("");
      expect(alias.stderr.trim()).toBe("");
      expect(JSON.parse(readFileSync(aliasReport, "utf8"))).toMatchObject({
        stop_reasons: [{ reason: "input_missing", detail: "unknown argument: --tree" }],
      });
      expect(git(fixture.root, "rev-parse", "HEAD")).toBe(headBefore);
    } finally {
      rmSync(baselineReport, { force: true });
      rmSync(envReport, { force: true });
      rmSync(aliasReport, { force: true });
      removeTestTree(fixture.root);
    }
  }, 120_000);

  it("CANDIDATE-U-RCODEMOD-049 keep fixture control binds the B overlay blob and offset", () => {
    const fixture = makeMoveFixture({
      protectedMove: true,
      includeResolutionTable: true,
      resolutionFile: "docs/design/harness/L4-basic-design/repository-placement.md",
      resolutionAction: "keep",
      overlayMovedPathReference: true,
    });
    try {
      const overlayPath = "docs/design/harness/L4-basic-design/repository-placement.md";
      const resolution = JSON.parse(
        git(fixture.root, "show", `${fixture.base}:${fixture.resolutionPath}`),
      ) as {
        resolutions: { file: string; blob: string; offset: number; text: string; action: string }[];
      };
      const entry = resolution.resolutions[0];
      const baseBlob = git(fixture.root, "rev-parse", `${fixture.base}:${overlayPath}`).trim();
      const t0Blob = git(fixture.root, "rev-parse", `${fixture.original}:${overlayPath}`).trim();
      const baseBytes = git(fixture.root, "show", `${fixture.base}:${overlayPath}`);
      expect(entry).toMatchObject({
        file: overlayPath,
        blob: baseBlob,
        offset: Buffer.byteLength(
          baseBytes.slice(0, baseBytes.indexOf("docs/design/harness/x.md")),
        ),
        text: "docs/design/harness/x.md",
        action: "keep",
      });
      expect(entry.blob).not.toBe(t0Blob);
      const expectedOverlay = git(fixture.root, "show", `${fixture.expectedTree}:${overlayPath}`);
      expect(expectedOverlay.match(/docs\/design\/harness\/x\.md/g)).toHaveLength(1);
      expect(expectedOverlay).toContain("Second fixture reference: design/harness/x.md");
    } finally {
      removeTestTree(fixture.root);
    }
  }, 120_000);

  it("CANDIDATE-U-RCODEMOD-049 no-overlay control uses valid legacy inputs and misses the B-only occurrence", () => {
    const fixture = makeMoveFixture({ protectedMove: true, overlayMovedPathReference: true });
    const reportPath = `${fixture.root}/without-overlay-report.json`;
    const overlayPath = "docs/design/harness/L4-basic-design/repository-placement.md";
    try {
      const result = runInternal(fixture, null, reportPath);
      expect(result.status).toBe(0);
      const invocation = JSON.parse(result.stdout) as {
        exit_code: number;
        report: Record<string, unknown>;
      };
      expect(invocation.exit_code).toBe(0);
      expect(invocation.report).not.toHaveProperty("effective_tree");
      expect(invocation.report.stop_reasons).toEqual([]);
      expect(invocation.report.tree_oid).not.toBe(fixture.expectedTree);
      expect(git(fixture.root, "show", `${fixture.original}:${overlayPath}`)).not.toContain(
        "docs/design/harness/x.md",
      );
      expect(git(fixture.root, "show", `${fixture.base}:${overlayPath}`)).toContain(
        "docs/design/harness/x.md",
      );
      expect(git(fixture.root, "show", `${fixture.effectiveCommit}:${overlayPath}`)).toContain(
        "docs/design/harness/x.md",
      );
      expect(git(fixture.root, "show", `${fixture.expectedTree}:${overlayPath}`)).toContain(
        "design/harness/x.md",
      );
      expect(
        git(fixture.root, "show", `${String(invocation.report.tree_oid)}:${overlayPath}`),
      ).not.toContain("docs/design/harness/x.md");
    } finally {
      removeTestTree(fixture.root);
    }
  }, 120_000);

  it("CANDIDATE-U-RCODEMOD-049: the internal effective tree is scanned and committed against logical T0", () => {
    const fixture = makeMoveFixture({
      protectedMove: true,
      includeResolutionTable: true,
      resolutionFile: "docs/design/harness/L4-basic-design/repository-placement.md",
      resolutionAction: "keep",
      overlayMovedPathReference: true,
    });
    const reportPath = `${fixture.root}/effective-report.json`;
    try {
      const effectiveTree = git(
        fixture.root,
        "rev-parse",
        `${fixture.effectiveCommit}^{tree}`,
      ).trim();
      const result = runInternal(fixture, effectiveTree, reportPath);
      expect(result.status).toBe(0);
      const invocation = JSON.parse(result.stdout) as {
        commitOid: string;
        exit_code: number;
        report: Record<string, unknown>;
      };
      expect(invocation.exit_code).toBe(0);
      expect(invocation.report).toMatchObject({
        base_commit: fixture.original,
        effective_tree: effectiveTree,
        tree_oid: fixture.expectedTree,
      });
      expect(git(fixture.root, "rev-parse", `${invocation.commitOid}^`).trim()).toBe(
        fixture.original,
      );
      expect(git(fixture.root, "rev-parse", `${invocation.commitOid}^{tree}`).trim()).toBe(
        fixture.expectedTree,
      );
      const overlayPath = "docs/design/harness/L4-basic-design/repository-placement.md";
      const expectedOverlay = git(fixture.root, "show", `${fixture.expectedTree}:${overlayPath}`);
      expect(expectedOverlay.match(/docs\/design\/harness\/x\.md/g)).toHaveLength(1);
      expect(expectedOverlay).toContain("Second fixture reference: design/harness/x.md");
    } finally {
      removeTestTree(fixture.root);
    }
  }, 120_000);

  it("CANDIDATE-U-RCODEMOD-049: the T0 blob counterpart is stale against effective tree E", () => {
    const fixture = makeMoveFixture({
      protectedMove: true,
      includeResolutionTable: true,
      resolutionFile: "docs/design/harness/L4-basic-design/repository-placement.md",
      resolutionAction: "keep",
      resolutionBlobVersion: "T0",
      overlayMovedPathReference: true,
    });
    try {
      const effectiveTree = git(
        fixture.root,
        "rev-parse",
        `${fixture.effectiveCommit}^{tree}`,
      ).trim();
      const result = runInternal(fixture, effectiveTree, `${fixture.root}/stale-keep-report.json`);
      expect(result.status).toBe(0);
      const invocation = JSON.parse(result.stdout) as {
        exit_code: number;
        report: Record<string, unknown>;
      };
      expect(invocation.exit_code).toBe(3);
      expect(invocation.report).toMatchObject({
        resolution_table: { status: "blocked", reason: "resolution_stale" },
        stop_reasons: [{ reason: "resolution_stale" }],
      });
    } finally {
      removeTestTree(fixture.root);
    }
  }, 120_000);

  it("CANDIDATE-U-RCODEMOD-050: no effective tree preserves the legacy report shape and tree", () => {
    const fixture = makeMoveFixture({ protectedMove: true });
    const reportPath = `${fixture.root}/legacy-report.json`;
    try {
      const result = runInternal(fixture, null, reportPath);
      expect(result.status).toBe(0);
      const invocation = JSON.parse(result.stdout) as {
        commitOid: string;
        exit_code: number;
        report: Record<string, unknown>;
      };
      expect(invocation.exit_code).toBe(0);
      expect(invocation.report).not.toHaveProperty("effective_tree");
      const legacyTree = invocation.report.tree_oid;
      expect(legacyTree).toMatch(/^[0-9a-f]{40}$/);
      expect(git(fixture.root, "rev-parse", `${invocation.commitOid}^{tree}`).trim()).toBe(
        legacyTree,
      );
      const legacyEntries = new Set(
        git(fixture.root, "ls-tree", "-r", "--name-only", String(legacyTree)).trim().split("\n"),
      );
      expect(legacyEntries).toContain("design/harness/x.md");
      expect(legacyEntries).not.toContain("docs/design/harness/x.md");
      expect(legacyEntries).toContain("product/parts/templates/prompts/template.txt");
      expect(legacyEntries).not.toContain("docs/templates/p/template.txt");
      expect(legacyEntries).toContain("product/parts/templates/state/vmodel.json");
      expect(legacyEntries).not.toContain("docs/templates/v.json");
      for (const path of [
        "docs/design/harness/L4-basic-design/repository-placement.md",
        "docs/design/harness/L6-function-design/design-protection-restructure-move.md",
        "src/github/design-protection.ts",
      ]) {
        expect(git(fixture.root, "rev-parse", `${String(legacyTree)}:${path}`).trim()).toBe(
          git(fixture.root, "rev-parse", `${fixture.original}:${path}`).trim(),
        );
      }
      const repeated = runInternal(fixture, null, `${fixture.root}/legacy-report-repeat.json`);
      expect(repeated.status).toBe(0);
      expect(JSON.parse(repeated.stdout)).toMatchObject({
        exit_code: 0,
        report: invocation.report,
      });
    } finally {
      removeTestTree(fixture.root);
    }
  }, 120_000);

  const assertInvalidEffectiveTree = (
    variant: "bad-oid" | "blob" | "commit" | "added-path" | "missing-path" | "mode",
  ) => {
    const fixture = makeMoveFixture({ protectedMove: true });
    const reportPath = `${fixture.root}/invalid-report.json`;
    try {
      const oid = git(fixture.root, "rev-parse", `${fixture.original}^{tree}`).trim();
      let invalid = "not-a-tree-oid";
      if (variant === "blob")
        invalid = git(fixture.root, "rev-parse", `${fixture.original}:src/a.ts`).trim();
      if (variant === "commit") invalid = fixture.original;
      if (variant === "added-path" || variant === "missing-path" || variant === "mode") {
        git(fixture.root, "read-tree", fixture.original);
        if (variant === "added-path") {
          writeRepoFile(fixture.root, "added-by-invalid-tree.txt", "extra\n");
          git(fixture.root, "add", "--", "added-by-invalid-tree.txt");
        } else if (variant === "missing-path") {
          git(fixture.root, "update-index", "--force-remove", "--", "src/a.ts");
        } else {
          git(fixture.root, "config", "core.filemode", "true");
          git(fixture.root, "update-index", "--chmod=+x", "--", "src/a.ts");
        }
        invalid = git(fixture.root, "write-tree").trim();
      }
      expect(invalid).not.toBe(oid);
      const headBefore = git(fixture.root, "rev-parse", "HEAD");
      const indexBefore = git(fixture.root, "write-tree");
      const worktreeBefore = git(fixture.root, "diff", "--raw");
      const stagedBefore = git(fixture.root, "diff", "--cached", "--raw");
      const refsBefore = git(fixture.root, "show-ref", "--head");
      const result = runInternal(fixture, invalid, reportPath);
      expect(result.status).toBe(0);
      const invocation = JSON.parse(result.stdout) as {
        commitOid?: string;
        exit_code: number;
        report: { stop_reasons: { reason: string }[] };
      };
      expect(invocation.exit_code).toBe(2);
      expect(invocation.commitOid).toBeUndefined();
      expect(invocation.report.stop_reasons).toEqual(
        expect.arrayContaining([expect.objectContaining({ reason: "input_missing" })]),
      );
      expect(git(fixture.root, "rev-parse", "HEAD")).toBe(headBefore);
      expect(git(fixture.root, "write-tree")).toBe(indexBefore);
      expect(git(fixture.root, "diff", "--raw")).toBe(worktreeBefore);
      expect(git(fixture.root, "diff", "--cached", "--raw")).toBe(stagedBefore);
      expect(git(fixture.root, "show-ref", "--head")).toBe(refsBefore);
    } finally {
      removeTestTree(fixture.root);
    }
  };
  it.each(["blob", "commit", "added-path", "missing-path", "mode"] as const)(
    "CANDIDATE-U-RCODEMOD-052: rejects invalid effective tree variant %s without writing a commit",
    assertInvalidEffectiveTree,
  );
  it.fails.each(["bad-oid"] as const)(
    "CANDIDATE-U-RCODEMOD-052: rejects invalid effective tree variant %s without writing a commit",
    assertInvalidEffectiveTree,
  );
});
