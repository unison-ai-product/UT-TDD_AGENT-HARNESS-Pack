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
  validateTrustedBaseInCheckout,
} from "./tree-hash-workspace.ts";

export interface ExpectedTreeRun {
  expectedTree: string;
  generatedCommit: string;
  report: Record<string, unknown>;
  rewrittenFiles: string[];
  checkoutPath: string;
  checkoutExistedDuringRun: true;
  statusPorcelainEmpty: boolean;
  trustedBase?: string;
  effectiveTreeOid?: string;
  overlaidPaths?: readonly string[];
}

function trustedGateFailure(
  reasons: Array<{ code: string; path?: string; detail?: string }>,
): Outcome {
  const missing = reasons.map(
    ({ code, path, detail }) => `${code}${path ? `:${path}` : ""}${detail ? `: ${detail}` : ""}`,
  );
  const codes = new Set(reasons.map(({ code }) => code));
  if (codes.has("restructure-bookkeeping-invalid")) return failed("bookkeeping_invalid", missing);
  if (codes.has("restructure-digest-mismatch")) return failed("digest_mismatch", missing);
  if (codes.has("restructure-table-missing") || codes.has("restructure-hand-edits-invalid"))
    return failed("table_invalid", missing, 1);
  if (codes.has("restructure-input-missing") || codes.has("restructure-hand-edits-missing"))
    return failed("input_missing", missing);
  // restructure-codemod-failed と未知の code は、どちらも codemod_stopped (exit 4) にする。
  return {
    exit: 4,
    classification: "codemod_stopped",
    codemodClassification: missing,
    ok: false,
    missing: [],
  };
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
    if (input.trustedBase !== undefined && !input.trustedExpectedTree)
      return failed("input_missing", ["trustedExpectedTree"]);
    checkoutPinnedCommit(input, run);
    if (input.trustedBase !== undefined) {
      const invalid = validateTrustedBaseInCheckout(input, run.checkoutPath);
      if (invalid) return invalid;
    }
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
    if (input.trustedBase !== undefined && input.trustedExpectedTree) {
      const built = input.trustedExpectedTree({
        repoDir: run.checkoutPath,
        trustedBase: input.trustedBase,
      });
      if (!built.ok) return trustedGateFailure(built.reasons);
      const report = built.report;
      const comparison = report.comparison_commit as Record<string, unknown> | undefined;
      if (
        built.trustedBase !== input.trustedBase ||
        built.t0Commit !== input.baseCommit ||
        !/^[0-9a-f]{40}$/.test(built.treeOid) ||
        !/^[0-9a-f]{40}$/.test(built.effectiveTreeOid) ||
        report.base_commit !== input.baseCommit ||
        report.effective_tree !== built.effectiveTreeOid ||
        comparison?.parent !== input.baseCommit ||
        comparison.tree !== built.treeOid ||
        comparison.verified !== true
      )
        return failed("effective_tree_mismatch", ["trustedExpectedTree postcondition"]);
      try {
        if (
          git(run.checkoutPath, ["cat-file", "-t", built.treeOid]).toString("ascii").trim() !==
          "tree"
        )
          throw new Error("expected tree oid is not a tree object");
        if (
          git(run.checkoutPath, ["cat-file", "-t", built.effectiveTreeOid])
            .toString("ascii")
            .trim() !== "tree"
        )
          throw new Error("effective tree oid is not a tree object");
      } catch {
        return failed("effective_tree_mismatch", ["trustedExpectedTree tree object"]);
      }
      return {
        expectedTree: built.treeOid,
        generatedCommit: "",
        report,
        rewrittenFiles: [],
        checkoutPath: run.checkoutPath,
        checkoutExistedDuringRun: true,
        statusPorcelainEmpty: readCheckoutStatus(run.checkoutPath),
        trustedBase: built.trustedBase,
        effectiveTreeOid: built.effectiveTreeOid,
        overlaidPaths: built.overlaidPaths,
      };
    }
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
