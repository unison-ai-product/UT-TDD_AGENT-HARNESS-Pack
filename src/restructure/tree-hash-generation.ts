import { listTreeFiles, type TreeEntry } from "./git-tree.ts";
import type { LoadedTreeHashTable } from "./tree-hash-inputs.ts";
import { failed, git } from "./tree-hash-support.ts";
import type { Outcome, TreeHashInput } from "./tree-hash-types.ts";
import {
  type CleanRun,
  checkoutPinnedCommit,
  introduceDirtyCheckoutProbe,
  readCheckoutStatus,
  runPinnedCodemod,
} from "./tree-hash-workspace.ts";

export interface ExpectedTreeRun {
  expectedTree: string;
  generatedCommit: string;
  report: Record<string, unknown>;
  rewrittenFiles: string[];
  checkoutPath: string;
  checkoutExistedDuringRun: true;
  statusPorcelainEmpty: boolean;
}

function entriesForTree(repo: string, treeish: string): Map<string, TreeEntry> {
  return new Map(listTreeFiles(repo, treeish).map((entry) => [entry.path, entry]));
}

function rewrittenPaths(
  repo: string,
  trees: { baseCommit: string; expectedTree: string },
  table: LoadedTreeHashTable,
): string[] {
  const base = entriesForTree(repo, trees.baseCommit);
  const expected = entriesForTree(repo, trees.expectedTree);
  const paths = new Set<string>();
  for (const entry of base.values()) {
    const move = table.moves.find((candidate) =>
      candidate.kind === "file"
        ? entry.path === candidate.from
        : entry.path.startsWith(`${candidate.from}/`),
    );
    const targetPath = move
      ? move.kind === "file"
        ? move.to
        : move.to + entry.path.slice(move.from.length)
      : entry.path;
    const target = expected.get(targetPath);
    if (target && target.oid !== entry.oid) paths.add(target.path);
  }
  return [...paths].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

export function generateExpectedTree(
  input: TreeHashInput,
  generation: { table: LoadedTreeHashTable; run: CleanRun; runNumber?: number },
): ExpectedTreeRun | Outcome {
  const { table, run, runNumber = 1 } = generation;
  try {
    checkoutPinnedCommit(input, run);
    introduceDirtyCheckoutProbe(run, input.beforeStatusCheck);
    if (!readCheckoutStatus(run.checkoutPath))
      return {
        exit: 2,
        classification: "checkout_dirty",
        ok: false,
        missing: [],
        checkoutPath: run.checkoutPath,
        checkoutExistedDuringRun: true,
      };
    if (input.testCodemodPort) {
      const generated = input.testCodemodPort.run({
        repoDir: run.checkoutPath,
        baseCommit: input.baseCommit,
        runNumber,
      });
      if (generated.stop)
        return {
          exit: 4,
          classification: "codemod_stopped",
          codemodClassification: generated.stop,
          ok: false,
          missing: [],
        };
      if (!generated.expectedTree) return failed("codemod_stopped", ["test port tree"]);
      git(run.checkoutPath, ["cat-file", "-e", `${generated.expectedTree}^{tree}`]);
      const report = generated.report ?? { test_fixture: true, tree_oid: generated.expectedTree };
      return {
        expectedTree: generated.expectedTree,
        generatedCommit: "",
        report,
        rewrittenFiles: generated.rewrittenFiles ?? [],
        checkoutPath: run.checkoutPath,
        checkoutExistedDuringRun: true,
        statusPorcelainEmpty: readCheckoutStatus(run.checkoutPath),
      };
    }
    const generated = runPinnedCodemod(input, table, run);
    if ("exit" in generated) return generated;
    return {
      ...generated,
      rewrittenFiles: rewrittenPaths(
        run.checkoutPath,
        { baseCommit: input.baseCommit, expectedTree: generated.expectedTree },
        table,
      ),
    };
  } catch (error) {
    return failed("codemod_stopped", [error instanceof Error ? error.message : "expected tree"]);
  }
}
