import { execFileSync } from "node:child_process";
import { TRANSITIONAL_PLACEMENT_ROWS } from "../schema/file-placement-table.ts";
import { checkOldPrefixReadiness } from "../schema/old-prefix-readiness.ts";
import { destinationOf, readMoveTable } from "./independent-check-inputs.ts";
import type { VerificationResult } from "./tree-hash-types.ts";

type Checkpoint = "4A-exit" | "4C-entry";
type Input = {
  repoRoot: string;
  t0Commit: string;
  codemodCommit: string;
  moveTable: { path: string; sha256: string };
  verification: VerificationResult;
  exactHead: string;
  checkpoint: Checkpoint;
  readiness: { ok: boolean; failures: unknown[] };
};
type Count = { path: string; count: number };
const OLD = "docs/test-design/harness/";
const TARGET = "dev/docs/test-design/harness/";
// This checkpoint compares only files rooted under OLD and TARGET. Other roots are out of scope.
const oid = /^[0-9a-f]{40}$/;
function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}
function multiset(paths: string[]): Count[] {
  const counts = new Map<string, number>();
  for (const path of paths) counts.set(path, (counts.get(path) ?? 0) + 1);
  return [...counts]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, count]) => ({ path, count }));
}
function delta(expected: Count[], actual: Count[]): Count[] {
  const a = new Map(actual.map((x) => [x.path, x.count]));
  return expected.flatMap((x) => {
    const n = x.count - (a.get(x.path) ?? 0);
    return n > 0 ? [{ path: x.path, count: n }] : [];
  });
}
function tracked(root: string, commit: string, prefix: string): string[] {
  return git(root, "ls-tree", "-r", "--name-only", "-z", commit)
    .split("\0")
    .filter((x) => x.startsWith(prefix));
}
function oldPrefixReady(root: string, head: string, expected: string[]) {
  // Invoke #2339 condition 4 only. Other readiness conditions are supplied by the already-run readiness gate.
  const files = git(root, "ls-tree", "-r", "--name-only", "-z", head).split("\0").filter(Boolean);
  return checkOldPrefixReadiness({
    trackedFiles: files,
    oldPrefixes: [OLD],
    transitionalRows: expected.map((path) => ({ path })),
  });
}
/** Independent exact-HEAD multiset acceptance oracle for the ④-B checkpoint. */
export function verifyTestDesignNamingRootCheckpoint(input: Input) {
  try {
    if (
      !input ||
      (input.checkpoint !== "4A-exit" && input.checkpoint !== "4C-entry") ||
      !input.readiness?.ok ||
      !oid.test(input.t0Commit) ||
      !oid.test(input.codemodCommit) ||
      !oid.test(input.exactHead) ||
      !input.moveTable ||
      !/^[0-9a-f]{64}$/.test(input.moveTable.sha256)
    )
      throw new Error("invalid binding or readiness");
    const moves = readMoveTable(input.repoRoot, {
      codemodCommit: input.codemodCommit,
      baseCommit: input.t0Commit,
      moveTable: input.moveTable,
    });
    if (!moves) throw new Error("move table invalid or digest mismatch");
    const digest = input.moveTable.sha256;
    const v = input.verification;
    if (
      !v ||
      v.inputs.base_commit !== input.t0Commit ||
      v.inputs.codemod_commit !== input.codemodCommit ||
      v.inputs.exact_head !== input.exactHead ||
      v.inputs.move_table.path !== input.moveTable.path ||
      v.inputs.move_table.sha256 !== digest
    )
      throw new Error("tree verification binding mismatch");
    const resolvedHead = git(input.repoRoot, "rev-parse", `${input.exactHead}^{commit}`);
    if (
      resolvedHead !== input.exactHead ||
      git(input.repoRoot, "rev-parse", `${input.codemodCommit}^{commit}`) !== input.codemodCommit ||
      git(input.repoRoot, "merge-base", "--is-ancestor", input.t0Commit, input.codemodCommit) !==
        "" ||
      git(input.repoRoot, "merge-base", "--is-ancestor", input.t0Commit, input.exactHead) !== ""
    )
      throw new Error("commit binding invalid");
    if (git(input.repoRoot, "rev-parse", `${input.exactHead}^{tree}`) !== v.actual_tree)
      throw new Error("actual tree mismatch");
    const sources = tracked(input.repoRoot, input.t0Commit, OLD);
    const targetSources = sources.filter((p) => destinationOf(p, moves).startsWith(TARGET));
    if (targetSources.length === 0) throw new Error("source coverage invalid");
    const compared = comparePathMultisets(
      targetSources.map((p) => destinationOf(p, moves)),
      tracked(input.repoRoot, input.exactHead, TARGET),
    );
    const { expected, actual, missing, extra } = compared;
    const duplicates = compared.duplicates;
    const residual = multiset(tracked(input.repoRoot, input.exactHead, OLD));
    const expectedTrn = sources
      .filter((path) =>
        TRANSITIONAL_PLACEMENT_ROWS.some((row) =>
          row.path.endsWith("/") ? path.startsWith(row.path) : path === row.path,
        ),
      )
      .filter((path) => !destinationOf(path, moves).startsWith(TARGET));
    const t0Residual = sources.filter((p) => !destinationOf(p, moves).startsWith(TARGET));
    const readinessFailures =
      expectedTrn.sort().join("\0") === t0Residual.sort().join("\0")
        ? oldPrefixReady(input.repoRoot, input.exactHead, expectedTrn)
        : [{ code: "old_prefix_transitional_mismatch", prefix: OLD }];
    const treeStable =
      v.match &&
      v.expected_tree === v.actual_tree &&
      v.rerun_expected_tree === v.expected_tree &&
      v.rerun_diff === 0;
    return {
      ok: treeStable && compared.ok && readinessFailures.length === 0,
      expected,
      actual,
      residual,
      missing,
      extra,
      duplicates,
      readinessFailures,
      binding: {
        checkpoint: input.checkpoint,
        exactHead: resolvedHead,
        t0Commit: input.t0Commit,
        moveTableSha256: digest,
        expectedTree: v.expected_tree,
      },
    };
  } catch (error) {
    return {
      ok: false,
      expected: [],
      actual: [],
      residual: [],
      missing: [],
      extra: [],
      duplicates: [],
      failures: [error instanceof Error ? error.message : String(error)],
    };
  }
}

export function comparePathMultisets(
  expectedPaths: readonly string[],
  actualPaths: readonly string[],
) {
  const expected = multiset([...expectedPaths]);
  const actual = multiset([...actualPaths]);
  const duplicates = [...expected, ...actual].filter((x) => x.count > 1);
  const missing = delta(expected, actual);
  const extra = delta(actual, expected);
  return {
    ok: !duplicates.length && !missing.length && !extra.length,
    expected,
    actual,
    duplicates,
    missing,
    extra,
  };
}
