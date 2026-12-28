import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createSystemCodemodPort,
  createTreeHashVerifierCodemodPort,
} from "../src/github/design-protection-restructure-codemod.ts";
import { BOOKKEEPING_PATHS } from "../src/github/design-protection-restructure-inputs.ts";
import { SystemGitCommandPort } from "../src/github/git-diff.ts";
import { loadGate } from "./support/design-protection-restructure-fixture.ts";
import {
  fixturePinFrom,
  makeMoveFixture,
} from "./support/design-protection-restructure-move-fixture.ts";
import { gitTextRaw as fixtureGit } from "./support/git.ts";
import { removeTestTree } from "./support/temp-tree.ts";

function git(root: string, args: readonly string[]): Buffer {
  return execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
}

// 群で囲むのは、独立検査 6 が regex literal の先頭の `/` を絶対 path の始まりと読まないため (#2868)。
const SCRIPTS_ROOT = /(?:scripts)(?=\/)/g;

describe("H_move production codemod pin preservation", () => {
  it("null T0 plus B pin preserves the pin and rewrites ordinary H_move references", async () => {
    const fixture = makeMoveFixture({
      preMove: true,
      protectedMove: true,
      moveScriptsDirectory: true,
      includeProductionCodemod: true,
      includeResolutionTable: true,
      resolutionFile: "docs/governance/repository-structure.md",
      resolutionAction: "keep",
    });
    try {
      const pinPath = "src/github/design-protection.ts";
      expect(fixtureGit(fixture.root, "show", `${fixture.original}:${pinPath}`)).toContain(
        "RESTRUCTURE_MOVE_PIN: RestructureMovePin | null = null",
      );
      expect(fixtureGit(fixture.root, "show", `${fixture.base}:${pinPath}`)).toContain(
        fixture.codemodEntryPath,
      );
      const gate = await loadGate();
      const gitPort = new SystemGitCommandPort(fixture.root);
      const treeHashPort = createTreeHashVerifierCodemodPort(gitPort);
      let preparedTree: ReturnType<typeof treeHashPort.buildExpectedTree> | undefined;
      await gate.checkDesignProtection({
        baseRef: fixture.base,
        headRef: fixture.head,
        git: gitPort,
        pin: fixturePinFrom(fixture),
        codemod: {
          buildExpectedTree(request) {
            preparedTree = treeHashPort.buildExpectedTree(request);
            return preparedTree;
          },
        },
      });
      if (!preparedTree?.ok || !preparedTree.treeEntries)
        throw new Error("production codemod did not prepare H_move tree entries");
      const expectedPaths = [...preparedTree.treeEntries.keys()];
      git(fixture.root, ["checkout", preparedTree.treeOid, "--", ...expectedPaths]);
      writeFileSync(join(fixture.root, "tests/t.test.ts"), 'test("manual", () => {});\n');
      git(fixture.root, ["add", "--", "tests/t.test.ts"]);
      git(fixture.root, ["commit", "--quiet", "-m", "fixture transformed H_move with manual edit"]);
      fixture.head = fixtureGit(fixture.root, "rev-parse", "HEAD").trim();

      const systemPort = createSystemCodemodPort(gitPort);
      const requests: unknown[] = [];
      let built: ReturnType<typeof systemPort.buildExpectedTree> | undefined;
      const result = await gate.checkDesignProtection({
        baseRef: fixture.base,
        headRef: fixture.head,
        git: gitPort,
        pin: fixturePinFrom(fixture),
        codemod: {
          buildExpectedTree(request) {
            requests.push(request);
            built = systemPort.buildExpectedTree(request);
            return built;
          },
        },
      });
      expect(result).toMatchObject({
        ok: true,
        classification: "restructure-move",
        restructure: { reasons: [] },
      });
      expect(requests).toHaveLength(1);
      const request = requests[0] as { effectiveTree?: { path: string }[] };
      expect(request.effectiveTree?.map((entry) => entry.path)).toEqual(BOOKKEEPING_PATHS);
      if (!built?.ok) throw new Error("production codemod did not produce expected tree");
      const expectedTree = result.restructure?.expectedTree;
      expect(expectedTree).toBe(built.treeOid);
      if (!expectedTree) throw new Error("gate omitted its expected tree");

      const l4Path = BOOKKEEPING_PATHS[0];
      const l6Path = BOOKKEEPING_PATHS[1];
      const repositoryStructurePath = "docs/governance/repository-structure.md";
      const baseL6 = fixtureGit(fixture.root, "show", `${fixture.base}:${l6Path}`);
      expect(fixtureGit(fixture.root, "show", `${expectedTree}:${l4Path}`)).toBe(
        fixtureGit(fixture.root, "show", `${fixture.base}:${l4Path}`),
      );
      expect(fixtureGit(fixture.root, "show", `${expectedTree}:${l6Path}`)).toBe(
        baseL6.replace(
          "scripts/codemod-restructure-internal.mjs",
          "dev/scripts/codemod-restructure-internal.mjs",
        ),
      );
      expect(fixtureGit(fixture.root, "show", `${expectedTree}:${pinPath}`)).toBe(
        fixtureGit(fixture.root, "show", `${fixture.base}:${pinPath}`),
      );
      const machineReadPath = "src/restructure/machine-read-markdown.ts";
      const baseMachineRead = fixtureGit(
        fixture.root,
        "show",
        `${fixture.base}:${machineReadPath}`,
      );
      expect(baseMachineRead.match(SCRIPTS_ROOT)).toHaveLength(1);
      expect(fixtureGit(fixture.root, "show", `${expectedTree}:${machineReadPath}`)).toBe(
        baseMachineRead.replace(SCRIPTS_ROOT, "dev/scripts"),
      );
      const baseStructure = fixtureGit(
        fixture.root,
        "show",
        `${fixture.base}:${repositoryStructurePath}`,
      );
      expect(baseStructure.match(SCRIPTS_ROOT)).toHaveLength(5);
      const expectedStructure = baseStructure.replace(SCRIPTS_ROOT, "dev/scripts");
      expect(expectedStructure).not.toContain("dev/dev/scripts");
      expect(fixtureGit(fixture.root, "show", `${expectedTree}:${repositoryStructurePath}`)).toBe(
        expectedStructure,
      );
      const baseCodemod = fixtureGit(
        fixture.root,
        "show",
        `${fixture.base}:scripts/codemod-restructure.mjs`,
      );
      expect(
        fixtureGit(fixture.root, "show", `${expectedTree}:dev/scripts/codemod-restructure.mjs`),
      ).toBe(
        baseCodemod.replaceAll('"../src/', '"../../src/').replace(SCRIPTS_ROOT, "dev/scripts"),
      );
      expect(
        fixtureGit(
          fixture.root,
          "ls-tree",
          expectedTree,
          "dev/scripts/codemod-restructure-internal.mjs",
        ),
      ).not.toBe("");
    } finally {
      removeTestTree(fixture.root);
    }
  }, 120_000);
});
