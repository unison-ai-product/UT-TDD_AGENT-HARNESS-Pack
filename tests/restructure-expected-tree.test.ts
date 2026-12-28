// oracle: dev/docs/test-design/harness/L7-unit/L7-design-protection-diff-gate-test-design.md §6
// 対象は再編移動の期待 tree の生成 (buildTrustedRestructureExpectedTree) と system codemod port。
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createSystemCodemodPort } from "../src/github/design-protection-restructure-codemod.ts";
import { buildTrustedRestructureExpectedTree } from "../src/github/design-protection-restructure-expected-tree.ts";
import { BOOKKEEPING_PATHS } from "../src/github/design-protection-restructure-inputs.ts";
import { SystemGitCommandPort } from "../src/github/git-diff.ts";
import { buildFromFixture } from "./support/design-protection-restructure-evaluate.ts";
import { commit, writeRepoFile } from "./support/design-protection-restructure-fixture.ts";
import {
  fixturePinFrom,
  makeMoveFixture,
} from "./support/design-protection-restructure-move-fixture.ts";
import { gitTextRaw as git } from "./support/git.ts";
import { removeTestTree } from "./support/temp-tree.ts";

type Fixture = ReturnType<typeof makeMoveFixture>;

function reasonCodes(result: ReturnType<typeof buildFromFixture>): string[] {
  return result.ok ? [] : result.reasons.map((reason) => reason.code);
}

function baseFile(fixture: Fixture, path: string): string {
  return git(fixture.root, "show", `${fixture.base}:${path}`);
}

function commitBaseMutation(
  fixture: Fixture,
  mutation: () => void,
  mutationAlreadyStaged = false,
): string {
  git(fixture.root, "checkout", "-B", "mutated-base", fixture.base);
  mutation();
  let base: string;
  if (mutationAlreadyStaged) {
    git(fixture.root, "commit", "--quiet", "-m", "mutate trusted base input");
    base = git(fixture.root, "rev-parse", "HEAD").trim();
  } else {
    base = commit(fixture.root, "mutate trusted base input");
  }
  fixture.report = { ...fixture.report, codemod_commit: base };
  return base;
}

describe("期待 tree の入力の検査 (U-DPROT-038 / 040)", () => {
  it.each([
    ["U-DPROT-038(c)", "descending"],
    ["U-DPROT-038(d)", "duplicate"],
  ] as const)("%s: 手編集一覧が %s なら codemod の前に止める", (_id, handEditsInvalid) => {
    const fixture = makeMoveFixture({
      protectedMove: true,
      secondManualEdit: true,
      handEditsInvalid,
    });
    const requests: unknown[] = [];
    try {
      const result = buildFromFixture(fixture, requests);
      expect(reasonCodes(result)).toContain("restructure-hand-edits-invalid");
      expect(requests).toEqual([]);
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it.each([
    ["U-DPROT-040(a)", { moveTableSha256: "f".repeat(64) }, /move.table/i],
    ["U-DPROT-040(d)", { handEditsSha256: "f".repeat(64) }, /hand.?edit/i],
  ] as const)("%s: pin の digest が B の blob と違う", (_id, pinOverride, detail) => {
    const fixture = makeMoveFixture({ protectedMove: true });
    const requests: unknown[] = [];
    try {
      const result = buildFromFixture(fixture, requests, {
        pin: { ...fixturePinFrom(fixture), ...pinOverride },
      });
      expect(result).toEqual({
        ok: false,
        reasons: [
          expect.objectContaining({
            code: "restructure-digest-mismatch",
            detail: expect.stringMatching(detail),
          }),
        ],
      });
      expect(requests).toEqual([]);
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("U-DPROT-040(b): 移動表末尾の改行差を digest mismatch にする", () => {
    const fixture = makeMoveFixture({ protectedMove: true, appendNewlineToBaseMoveTable: true });
    const requests: unknown[] = [];
    try {
      const tableBlob = baseFile(fixture, fixture.moveTablePath);
      expect(createHash("sha256").update(tableBlob, "utf8").digest("hex")).not.toBe(
        fixture.moveTableSha256,
      );
      expect(reasonCodes(buildFromFixture(fixture, requests))).toEqual([
        "restructure-digest-mismatch",
      ]);
      expect(requests).toEqual([]);
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("U-DPROT-040(c): working-tree CRLF ではなく B blob を digest する", () => {
    const fixture = makeMoveFixture({ protectedMove: true });
    const requests: unknown[] = [];
    try {
      const blob = baseFile(fixture, fixture.moveTablePath);
      writeRepoFile(fixture.root, fixture.moveTablePath, blob.replace(/\n/g, "\r\n"));
      expect(buildFromFixture(fixture, requests)).toMatchObject({
        ok: true,
        treeOid: fixture.expectedTree,
      });
      expect(requests).toHaveLength(1);
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("U-DPROT-040(e): report の解決表 digest が pin と違う", () => {
    const fixture = makeMoveFixture({ protectedMove: true, includeResolutionTable: true });
    const requests: unknown[] = [];
    try {
      const result = buildFromFixture(fixture, requests, {
        report: {
          ...fixture.report,
          resolution_table: {
            status: "selected",
            path: fixture.resolutionPath,
            sha256: "f".repeat(64),
          },
        },
      });
      expect(reasonCodes(result)).toEqual(["restructure-digest-mismatch"]);
      expect(requests).toHaveLength(1);
    } finally {
      removeTestTree(fixture.root);
    }
  });
});

describe("記帳の path の重ね合わせ", () => {
  it.each([
    "deleted",
    "added",
    "mode",
    "renamed",
  ] as const)("CANDIDATE-U-DPROT-056: %s bookkeeping path mutation blocks before codemod", (variant) => {
    const missingFromT0 = variant === "added" ? BOOKKEEPING_PATHS[1] : undefined;
    const fixture = makeMoveFixture({
      protectedMove: true,
      ...(missingFromT0 ? { omitBookkeepingFromT0: missingFromT0 } : {}),
    });
    const requests: unknown[] = [];
    try {
      const target = variant === "added" ? BOOKKEEPING_PATHS[1] : BOOKKEEPING_PATHS[2];
      const base = commitBaseMutation(
        fixture,
        () => {
          if (variant === "deleted") git(fixture.root, "rm", "--", target);
          else if (variant === "renamed") git(fixture.root, "mv", target, `${target}.moved`);
          else if (variant === "mode") {
            git(fixture.root, "config", "core.filemode", "true");
            git(fixture.root, "update-index", "--chmod=+x", "--", target);
          } else {
            writeRepoFile(fixture.root, target, `${baseFile(fixture, target)}\nnew base version\n`);
          }
        },
        variant === "mode",
      );
      const result = buildFromFixture(fixture, requests, { baseRef: base });
      expect(result).toMatchObject({
        ok: false,
        reasons: expect.arrayContaining([
          expect.objectContaining({ code: "restructure-bookkeeping-invalid", path: target }),
        ]),
      });
      expect(requests).toHaveLength(0);
    } finally {
      removeTestTree(fixture.root);
    }
  }, 120_000);

  it("CANDIDATE-U-DPROT-057: a moved bookkeeping document is overlaid at its source path", () => {
    const fixture = makeMoveFixture({ protectedMove: true, moveBookkeepingDesign: true });
    const requests: unknown[] = [];
    try {
      expect(buildFromFixture(fixture, requests)).toMatchObject({ ok: true });
      const request = requests[0] as { effectiveTree?: { path: string }[] };
      expect(request.effectiveTree?.map((entry) => entry.path)).toContain(BOOKKEEPING_PATHS[1]);
      expect(request.effectiveTree?.map((entry) => entry.path)).not.toContain(
        "docs/archive/design-protection-restructure-move.md",
      );
    } finally {
      removeTestTree(fixture.root);
    }
  }, 120_000);

  it.each([
    "pin literal",
    "move table digest",
    "RP row digest",
  ] as const)("CANDIDATE-U-DPROT-058: %s mismatch fails before codemod", (kind) => {
    const fixture = makeMoveFixture({ protectedMove: true });
    const calls: unknown[] = [];
    try {
      const base = commitBaseMutation(fixture, () => {
        if (kind === "move table digest") {
          writeRepoFile(
            fixture.root,
            fixture.moveTablePath,
            `${baseFile(fixture, fixture.moveTablePath)}\n`,
          );
          return;
        }
        const path = kind === "pin literal" ? BOOKKEEPING_PATHS[2] : BOOKKEEPING_PATHS[0];
        writeRepoFile(
          fixture.root,
          path,
          baseFile(fixture, path).replace(fixture.moveTableSha256, "f".repeat(64)),
        );
      });
      expect(reasonCodes(buildFromFixture(fixture, calls, { baseRef: base }))).toContain(
        "restructure-digest-mismatch",
      );
      expect(calls).toHaveLength(0);
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("CANDIDATE-U-DPROT-058(d): superseded RP rows do not shadow the single current row", () => {
    const fixture = makeMoveFixture({ protectedMove: true });
    try {
      const base = commitBaseMutation(fixture, () => {
        const current = baseFile(fixture, BOOKKEEPING_PATHS[0]);
        writeRepoFile(
          fixture.root,
          BOOKKEEPING_PATHS[0],
          `${current}\n| old/issue9999-moves.json | ${"d".repeat(64)} | ${"e".repeat(40)} | superseded | old |\n`,
        );
      });
      expect(buildFromFixture(fixture, [], { baseRef: base })).toMatchObject({ ok: true });
    } finally {
      removeTestTree(fixture.root);
    }
  }, 120_000);

  it.each([
    "missing",
    "duplicate",
    "missing-pin",
    "null-pin",
    "duplicate-pin",
  ] as const)("CANDIDATE-U-DPROT-059: %s current RP row fails closed", (variant) => {
    const fixture = makeMoveFixture({ protectedMove: true });
    const calls: unknown[] = [];
    try {
      const base = commitBaseMutation(fixture, () => {
        if (variant === "missing-pin" || variant === "null-pin" || variant === "duplicate-pin") {
          const path = BOOKKEEPING_PATHS[2];
          const source = baseFile(fixture, path);
          const declaration = source
            .split(/\r?\n/)
            .find((line) => line.includes("export const RESTRUCTURE_MOVE_PIN"));
          if (!declaration) throw new Error("fixture pin declaration missing");
          const next =
            variant === "missing-pin"
              ? source.replace(`${declaration}\n`, "")
              : variant === "null-pin"
                ? source.replace(/(export const RESTRUCTURE_MOVE_PIN[^=]*=\s*).*(;)/, "$1null$2")
                : `${source}\n${declaration}\n`;
          writeRepoFile(fixture.root, path, next);
        } else {
          const source = baseFile(fixture, BOOKKEEPING_PATHS[0]);
          const row = source.split(/\r?\n/).find((line) => line.includes(fixture.moveTablePath));
          if (!row) throw new Error("fixture RP row missing");
          const next =
            variant === "missing"
              ? source
                  .split(/\r?\n/)
                  .filter((line) => line !== row)
                  .join("\n")
              : `${source}\n${row}`;
          writeRepoFile(fixture.root, BOOKKEEPING_PATHS[0], next);
        }
      });
      expect(reasonCodes(buildFromFixture(fixture, calls, { baseRef: base }))).toContain(
        "restructure-digest-mismatch",
      );
      expect(calls).toHaveLength(0);
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("CANDIDATE-U-DPROT-054: system port overlays all three B blobs onto trusted T0", () => {
    const fixture = makeMoveFixture({
      protectedMove: true,
      overlayMovedPathReference: true,
      includeProductionCodemod: true,
    });
    const requests: unknown[] = [];
    try {
      expect(git(fixture.root, "show", `${fixture.base}:package-lock.json`)).toBe(
        readFileSync(join(process.cwd(), "package-lock.json"), "utf8"),
      );
      expect(existsSync(join(fixture.root, "node_modules"))).toBe(false);
      const objectsBefore = git(
        fixture.root,
        "cat-file",
        "--batch-all-objects",
        "--batch-check=%(objectname)",
      )
        .trim()
        .split("\n")
        .sort();
      const refsBefore = git(fixture.root, "for-each-ref", "--format=%(refname) %(objectname)");
      const statusBefore = git(fixture.root, "status", "--porcelain", "--untracked-files=all");

      const gitPort = new SystemGitCommandPort(fixture.root);
      const systemPort = createSystemCodemodPort(gitPort);
      let portResult: ReturnType<typeof systemPort.buildExpectedTree> | undefined;
      const result = buildTrustedRestructureExpectedTree({
        trustedBase: fixture.base,
        git: gitPort,
        pin: fixturePinFrom(fixture),
        codemod: {
          buildExpectedTree: (request) => {
            requests.push(request);
            portResult = systemPort.buildExpectedTree(request);
            return portResult;
          },
        },
      });

      expect(result).toMatchObject({ ok: true, treeOid: fixture.expectedTree });
      expect(requests).toHaveLength(1);
      const request = requests[0] as { effectiveTree?: { path: string }[] };
      expect(request.effectiveTree?.map((entry) => entry.path)).toEqual(BOOKKEEPING_PATHS);
      expect(requests[0]).toMatchObject({
        codemodCommit: fixture.base,
      });
      expect(portResult).toMatchObject({ ok: true, effectiveTreeOid: expect.any(String) });
      if (!portResult?.ok) throw new Error("system codemod port did not return a tree");
      const report = portResult.report as {
        base_commit: string;
        effective_tree: string;
        tree_oid: string;
      };
      if (!portResult.effectiveTreeEntries)
        throw new Error("system port omitted effective tree entries");
      expect(report).toMatchObject({
        base_commit: fixture.original,
        effective_tree: portResult.effectiveTreeOid,
        tree_oid: fixture.expectedTree,
      });
      expect(portResult.comparisonCommitVerified).toBe(true);
      for (const path of BOOKKEEPING_PATHS) {
        expect(portResult.effectiveTreeEntries.get(path)?.oid).toBe(
          git(fixture.root, "rev-parse", `${fixture.base}:${path}`).trim(),
        );
      }
      const objectsAfter = git(
        fixture.root,
        "cat-file",
        "--batch-all-objects",
        "--batch-check=%(objectname)",
      )
        .trim()
        .split("\n")
        .sort();
      expect(objectsAfter).toEqual(objectsBefore);
      expect(git(fixture.root, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(
        refsBefore,
      );
      expect(git(fixture.root, "status", "--porcelain", "--untracked-files=all")).toBe(
        statusBefore,
      );
    } finally {
      removeTestTree(fixture.root);
    }
  }, 120_000);

  it("CANDIDATE-U-RCODEMOD-091: dependency preflight stops before the production entry runs", () => {
    const markerRoot = mkdtempSync(join(tmpdir(), "ut-tdd-pinned-gate-marker-"));
    const markerPath = join(markerRoot, "child-launched");
    const fixture = makeMoveFixture({
      protectedMove: true,
      includeProductionCodemod: true,
      modifyPackageLock: true,
      productionEntrySource: `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(markerPath)}, "launched");\nexport function runCodemodWithEffectiveTree() { throw new Error("child should not run"); }\n`,
    });
    try {
      const gitPort = new SystemGitCommandPort(fixture.root);
      const systemPort = createSystemCodemodPort(gitPort);
      let portResult: ReturnType<typeof systemPort.buildExpectedTree> | undefined;
      const result = buildTrustedRestructureExpectedTree({
        trustedBase: fixture.base,
        git: gitPort,
        pin: fixturePinFrom(fixture),
        codemod: {
          buildExpectedTree: (request) => {
            portResult = systemPort.buildExpectedTree(request);
            return portResult;
          },
        },
      });
      expect(result.ok).toBe(false);
      expect(portResult).toMatchObject({
        ok: false,
        exitCode: 2,
        stopReasons: [
          expect.stringContaining("codemod dependency resolution stopped before execution:"),
        ],
      });
      expect(JSON.stringify(result)).toContain(
        "codemod dependency resolution stopped before execution:",
      );
      expect(existsSync(markerPath)).toBe(false);
    } finally {
      removeTestTree(fixture.root);
      rmSync(markerRoot, { recursive: true, force: true });
    }
  }, 120_000);
});
