import { createHash } from "node:crypto";
import type { RedContext } from "./red-pair.ts";
import { importRepoModule } from "./repo-layout.ts";
import { type Files, GitRepo } from "./restructure-tree-hash-fixture.ts";

const MODULE_PATH = "src/restructure/doctor-test-design-naming-root-checkpoint.ts";
// Synthetic fixture paths stay outside restructure-codemod's literal-reference scan.
export const OLD_ROOT = ["docs", "test" + "-design", "harness"].join("/");
export const TARGET_ROOT = ["dev", "docs", "test" + "-design", "harness"].join("/");
export const MOVE_TABLE_PATH = [
  "docs",
  "governance",
  "candidates",
  "v4-roadmap",
  "migration",
  "checkpoint-fixture.json",
].join("/");
const loaded: Record<string, (input: Record<string, unknown>) => unknown> | null =
  await importRepoModule(MODULE_PATH).then(
    (module) => module as Record<string, (input: Record<string, unknown>) => unknown>,
    () => null,
  );
const noop: unknown = new Proxy(() => noop, { get: () => noop, apply: () => noop });

export function api(t: RedContext) {
  return {
    verify: (input: Record<string, unknown>) => {
      if (t.mode === "pair") return noop;
      const fn = loaded?.verifyTestDesignNamingRootCheckpoint;
      if (typeof fn !== "function")
        throw new Error(`not implemented: ${MODULE_PATH}#verifyTestDesignNamingRootCheckpoint`);
      return fn(input) as Record<string, unknown>;
    },
  };
}

export function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function files(paths: readonly string[]): Files {
  return Object.fromEntries(paths.map((path) => [path, { content: `${path}\n` }]));
}

export function fixture(
  sourcePaths = [`${OLD_ROOT}/L9-old/L10-sample-test-design.md`],
  extraT0Files: string[] = [],
) {
  const repo = GitRepo.init();
  const oldResidual = `${OLD_ROOT}/resource-kernel-fixture-manifest.yaml`;
  const baseFiles = files([...sourcePaths, oldResidual, ...extraT0Files]);
  const base = repo.commit(repo.tree(baseFiles), [], "approved T0");
  const moves = sourcePaths.map((from) => ({
    from,
    to: from.replace(`${OLD_ROOT}/`, `${TARGET_ROOT}/`).replace("L9-old", "L10-new"),
    kind: "file" as const,
  }));
  const tableBytes = Buffer.from(
    `${JSON.stringify({ schema_version: 1, base_commit: base, moves })}\n`,
  );
  const codemodFiles = { ...baseFiles, [MOVE_TABLE_PATH]: { content: tableBytes } };
  const codemodCommit = repo.commit(repo.tree(codemodFiles), [base], "freeze move table");
  const targetPaths = moves.map((move) => move.to);
  const expectedTree = repo.tree(files([...targetPaths, oldResidual]));
  const head = repo.commit(expectedTree, [base], "checkpoint head sibling of codemod");
  const verificationFor = (
    exactHead: string,
    actualTree: string,
    verifiedTree: string = expectedTree,
  ) => ({
    inputs: {
      base_commit: base,
      move_table: { path: MOVE_TABLE_PATH, sha256: sha256(tableBytes) },
      codemod_commit: codemodCommit,
      exact_head: exactHead,
    },
    expected_tree: verifiedTree,
    actual_tree: actualTree,
    match: verifiedTree === actualTree,
    rerun_expected_tree: verifiedTree,
    rerun_diff: 0,
    mismatch: { counts: {}, entries: [] },
  });
  return {
    repo,
    base,
    codemodFiles,
    codemodCommit,
    head,
    oldResidual,
    targetPaths,
    expectedTree,
    tableSha256: sha256(tableBytes),
    verificationFor,
    verification: verificationFor(head, expectedTree),
  };
}

export function input(
  s: ReturnType<typeof fixture>,
  checkpoint: "4A-exit" | "4C-entry" = "4A-exit",
) {
  return {
    repoRoot: s.repo.dir,
    t0Commit: s.base,
    codemodCommit: s.codemodCommit,
    moveTable: s.verification.inputs.move_table,
    verification: s.verification,
    exactHead: s.head,
    checkpoint,
    readiness: { ok: true, failures: [] },
  };
}
