import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTreeHashVerifierCodemodPort } from "../src/github/design-protection-restructure-codemod.ts";
import { buildTrustedRestructureExpectedTree } from "../src/github/design-protection-restructure-expected-tree.ts";
import { SystemGitCommandPort } from "../src/github/git-diff.ts";
import { runVerification } from "../src/restructure/tree-hash.ts";
import {
  fixturePinFrom,
  makeMoveFixture,
} from "./support/design-protection-restructure-move-fixture.ts";
import { gitTextRaw as git } from "./support/git.ts";
import { greenOracle, type RedContext } from "./support/red-pair.ts";
import { removeTestTree } from "./support/temp-tree.ts";

type Fixture = ReturnType<typeof makeMoveFixture>;
type GateResult = ReturnType<typeof buildTrustedRestructureExpectedTree>;
interface VerifierObservation {
  repoDir: string;
  treesReadable: boolean;
  clean: boolean;
  packObjects: string[];
  expectedObjects: string[];
  crlfWorkingBytes: boolean;
  crlfBlobMatches: boolean;
}

function packIndexPaths(repo: string): string[] {
  const directory = join(repo, ".git", "objects", "pack");
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.endsWith(".idx"))
    .map((name) => join(directory, name))
    .sort();
}

function packedObjectIds(repo: string, indexPath: string): string[] {
  const output = execFileSync("git", ["-C", repo, "verify-pack", "-v", indexPath], {
    encoding: "utf8",
    windowsHide: true,
  });
  return output
    .split(/\r?\n/)
    .flatMap((line) => /^([0-9a-f]{40}) (?:commit|tree|blob|tag) /.exec(line)?.[1] ?? []);
}

function exactHeadWithoutBookkeeping(fixture: Fixture): string {
  git(fixture.root, "checkout", "--detach", fixture.base);
  execFileSync("git", ["-C", fixture.root, "cherry-pick", "--no-commit", fixture.pr], {
    encoding: "utf8",
    windowsHide: true,
  });
  git(fixture.root, "rm", "--", fixture.moveTablePath, fixture.handEditsPath);
  const tree = git(fixture.root, "write-tree").trim();
  const head = git(
    fixture.root,
    "commit-tree",
    tree,
    "-p",
    fixture.base,
    "-m",
    "fixture exact head without bookkeeping tables",
  ).trim();
  git(fixture.root, "checkout", "--detach", head);
  return head;
}

function addOriginMainDescendant(fixture: Fixture): void {
  const tree = git(fixture.root, "rev-parse", `${fixture.base}^{tree}`).trim();
  const tip = git(
    fixture.root,
    "commit-tree",
    tree,
    "-p",
    fixture.base,
    "-m",
    "newer origin main",
  ).trim();
  git(fixture.root, "update-ref", "refs/remotes/origin/main", tip);
}

function trustedInput({
  fixture,
  exactHead,
  results,
  codemodTransfer = false,
  verifierRepos = [],
  verifierObservations = [],
}: {
  fixture: Fixture;
  exactHead: string;
  results: GateResult[];
  codemodTransfer?: boolean;
  verifierRepos?: string[];
  verifierObservations?: VerifierObservation[];
}) {
  return {
    repoDir: fixture.root,
    baseCommit: fixture.original,
    codemodCommit: fixture.base,
    exactHead,
    moveTable: { path: fixture.moveTablePath, sha256: fixture.moveTableSha256 },
    trustedBase: fixture.base,
    trustedExpectedTree: ({ repoDir, trustedBase }: { repoDir: string; trustedBase: string }) => {
      verifierRepos.push(repoDir);
      git(repoDir, "config", "core.autocrlf", "true");
      const beforePackIndexes = packIndexPaths(repoDir);
      let crlfWorkingBytes = false;
      try {
        crlfWorkingBytes = readFileSync(join(repoDir, "dev/scripts/crlf-probe.ps1")).includes(
          Buffer.from("\r\n"),
        );
      } catch {
        crlfWorkingBytes = false;
      }
      const gitPort = new SystemGitCommandPort(repoDir);
      const result = buildTrustedRestructureExpectedTree({
        git: gitPort,
        trustedBase,
        pin: fixturePinFrom(fixture),
        ...(codemodTransfer ? { codemod: createTreeHashVerifierCodemodPort(gitPort) } : {}),
      });
      results.push(result);
      let treesReadable = false;
      if (result.ok) {
        try {
          treesReadable =
            git(repoDir, "cat-file", "-t", result.treeOid).trim() === "tree" &&
            git(repoDir, "cat-file", "-t", result.effectiveTreeOid).trim() === "tree";
        } catch {
          treesReadable = false;
        }
      }
      let clean = false;
      try {
        clean = git(repoDir, "status", "--porcelain", "--untracked-files=all") === "";
      } catch {
        clean = false;
      }
      const newPackObjects = packIndexPaths(repoDir)
        .filter((path) => !beforePackIndexes.includes(path))
        .flatMap((path) => packedObjectIds(repoDir, path));
      const packObjects = [...new Set(newPackObjects)].sort();
      let expectedObjects: string[] = [];
      let crlfBlobMatches = false;
      if (result.ok) {
        try {
          expectedObjects = [
            ...new Set(
              git(
                fixture.root,
                "rev-list",
                "--objects",
                result.treeOid,
                result.effectiveTreeOid,
                `^${trustedBase}`,
              )
                .trim()
                .split(/\r?\n/)
                .filter(Boolean)
                .map((line) => line.slice(0, 40)),
            ),
          ].sort();
          crlfBlobMatches =
            git(repoDir, "rev-parse", `${result.treeOid}:dev/scripts/crlf-probe.ps1`).trim() ===
            git(fixture.root, "rev-parse", `${fixture.base}:dev/scripts/crlf-probe.ps1`).trim();
        } catch {
          expectedObjects = [];
          crlfBlobMatches = false;
        }
      }
      verifierObservations.push({
        repoDir,
        treesReadable,
        clean,
        packObjects,
        expectedObjects,
        crlfWorkingBytes,
        crlfBlobMatches,
      });
      return result;
    },
  };
}

function assertCleanExactHead(t: RedContext, fixture: Fixture, exactHead: string): void {
  const paths = git(fixture.root, "ls-tree", "-r", "--name-only", exactHead).trim().split("\n");
  t.expect(paths).not.toContain(fixture.moveTablePath);
  t.expect(paths).not.toContain(fixture.handEditsPath);
  t.expect(paths).not.toContain(fixture.resolutionPath);
  t.expect(git(fixture.root, "rev-parse", `${exactHead}^`).trim()).toBe(fixture.base);
}

greenOracle(
  "CANDIDATE-U-RTREEHASH-050: actual trusted gate TE matches an exact head without bookkeeping sidecars",
  (t) => {
    const fixture = makeMoveFixture({
      protectedMove: true,
      overlayMovedPathReference: true,
      includeProductionCodemod: true,
      omitManualEdit: true,
      crlfProbe: true,
    });
    try {
      const exactHead = exactHeadWithoutBookkeeping(fixture);
      assertCleanExactHead(t, fixture, exactHead);
      addOriginMainDescendant(fixture);
      const beforeObjects = git(
        fixture.root,
        "cat-file",
        "--batch-all-objects",
        "--batch-check=%(objectname)",
      );
      const beforeRefs = git(fixture.root, "for-each-ref", "--format=%(refname) %(objectname)");
      const beforeStatus = git(fixture.root, "status", "--porcelain", "--untracked-files=all");
      const beforeIndex = readFileSync(join(fixture.root, ".git", "index"));
      const direct = buildTrustedRestructureExpectedTree({
        git: new SystemGitCommandPort(fixture.root),
        trustedBase: fixture.base,
        pin: fixturePinFrom(fixture),
      });
      const gateRuns: GateResult[] = [];
      const verifierRepos: string[] = [];
      const verifierObservations: VerifierObservation[] = [];
      const verified = runVerification(
        trustedInput({
          fixture,
          exactHead,
          results: gateRuns,
          codemodTransfer: true,
          verifierRepos,
          verifierObservations,
        }),
      );
      const result = verified.result as
        | {
            match: boolean;
            expected_tree: string;
            actual_tree: string;
            inputs: Record<string, unknown>;
          }
        | undefined;

      t.expect(direct.ok).toBe(true);
      t.expect(gateRuns).toHaveLength(2);
      t.expect(verifierRepos).toHaveLength(2);
      t.expect(verifierObservations).toHaveLength(2);
      t.expect(verified.ok).toBe(true);
      t.expect(result?.match).toBe(true);
      if (direct.ok && result) {
        t.expect(result.expected_tree).toBe(direct.treeOid);
        t.expect(result.actual_tree).toBe(direct.treeOid);
        t.expect(result.inputs.effective_tree).toBe(direct.effectiveTreeOid);
        t.expect(result.inputs.overlaid_paths).toEqual(direct.overlaidPaths);
        t.expect(result.inputs.base_commit).toBe(fixture.original);
        t.expect(result.inputs.trusted_base).toBe(fixture.base);
        t.expect(result.inputs.exact_head).toBe(exactHead);
        for (const observation of verifierObservations) {
          t.expect(observation.repoDir).not.toBe(fixture.root);
          t.expect(observation.treesReadable).toBe(true);
          t.expect(observation.clean).toBe(true);
          t.expect(observation.expectedObjects.length).toBeGreaterThan(0);
          t.expect(observation.packObjects).toEqual(observation.expectedObjects);
          t.expect(observation.packObjects).toContain(direct.treeOid);
          t.expect(observation.packObjects).toContain(direct.effectiveTreeOid);
          t.expect(observation.crlfWorkingBytes).toBe(true);
          t.expect(observation.crlfBlobMatches).toBe(true);
        }
      }
      for (const repoDir of verifierRepos) t.expect(existsSync(repoDir)).toBe(false);
      t.expect(
        git(fixture.root, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)"),
      ).toBe(beforeObjects);
      t.expect(git(fixture.root, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(
        beforeRefs,
      );
      t.expect(git(fixture.root, "status", "--porcelain", "--untracked-files=all")).toBe(
        beforeStatus,
      );
      t.expect(readFileSync(join(fixture.root, ".git", "index"))).toEqual(beforeIndex);
    } finally {
      removeTestTree(fixture.root);
    }
  },
);

it("CANDIDATE-U-RTREEHASH-050: retained bookkeeping sidecars are rejected as outside scope", () => {
  const fixture = makeMoveFixture({
    protectedMove: true,
    overlayMovedPathReference: true,
    includeProductionCodemod: true,
    omitManualEdit: true,
  });
  try {
    addOriginMainDescendant(fixture);
    const gateRuns: GateResult[] = [];
    const verified = runVerification(
      trustedInput({
        fixture,
        exactHead: fixture.head,
        results: gateRuns,
        codemodTransfer: true,
      }),
    );
    const result = verified.result as {
      match: boolean;
      mismatch: { entries: { path: string; classification: string }[] };
    };
    expect(verified.ok).toBe(false);
    expect(verified.exit).toBe(1);
    expect(verified.classification).toBe("tree_mismatch");
    expect(result.match).toBe(false);
    for (const path of [fixture.moveTablePath, fixture.handEditsPath]) {
      expect(result.mismatch.entries).toContainEqual(
        expect.objectContaining({ path, classification: "outside_codemod_scope" }),
      );
    }
  } finally {
    removeTestTree(fixture.root);
  }
});
