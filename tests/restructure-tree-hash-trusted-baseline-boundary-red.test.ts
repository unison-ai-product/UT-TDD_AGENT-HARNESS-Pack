import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe } from "vitest";
import { trustedRestructureExpectedTree } from "../src/github/restructure-tree-hash-adapter.ts";
import { stableJson } from "../src/restructure/tree-hash-support.ts";
import { singleLogicalRoot } from "../src/shared/logical-roots.ts";
import { greenOracle } from "./support/red-pair.ts";
import {
  api,
  MOVE_TABLE_PATH,
  type Scenario,
  scenario,
  verifyInput,
} from "./support/restructure-tree-hash-fixture.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

// 検査スクリプトは HEAD snapshot から読む (import.meta の live root 参照は test-repository-isolation が禁じる)。
function verifyScript(): string {
  const root = headSnapshotRoot();
  return join(root, singleLogicalRoot(root, "scripts"), "verify-restructure-tree.mjs");
}

// HEAD snapshot には node_modules が無い。bare specifier (yaml 等) だけ実行 root の依存から解決する hook。
const RESOLVE_HOOK = `export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND" || /^([./]|file:|node:)/.test(specifier)) throw error;
    return nextResolve(specifier, { ...context, parentURL: process.env.RTREEHASH_DEP_PARENT });
  }
}`;

function executionRoot(): string {
  const root = process.env.UT_TDD_TEST_EXECUTION_ROOT;
  if (!root) throw new Error("test execution root is required");
  return root;
}

function dependencyPreload(dir: string): string {
  const preload = join(dir, "preload.mjs");
  writeFileSync(
    preload,
    `import { register } from "node:module";\nregister("data:text/javascript," + encodeURIComponent(${JSON.stringify(RESOLVE_HOOK)}));\n`,
  );
  return pathToFileURL(preload).href;
}

function withScenario(body: (s: Scenario) => void): void {
  const s = scenario({ trustedBaseline: true });
  try {
    body(s);
  } finally {
    s.repo.cleanup();
  }
}

function treeEntries(s: Scenario, treeOid: string): Map<string, Record<string, unknown>> {
  return new Map(
    Object.entries(s.repo.ls(treeOid)).map(([path, entry]) => [
      path,
      {
        mode: entry.mode,
        type: entry.mode === "160000" ? "commit" : "blob",
        oid: entry.sha,
        path,
        pathBytes: Buffer.from(path),
      },
    ]),
  );
}

function trustedInput(
  s: Scenario,
  exactHead: string,
  calls: Record<string, unknown>[] = [],
  extra: Record<string, unknown> = {},
  mutate: (result: Record<string, unknown>) => Record<string, unknown> = (result) => result,
): Record<string, unknown> {
  if (!s.trustedBase) throw new Error("trusted baseline fixture required");
  const effectiveFiles = {
    ...s.files,
    ...Object.fromEntries(s.bookkeepingPaths.map((path) => [path, { content: `B ${path}\n` }])),
  };
  const effectiveTreeOid = s.repo.tree(effectiveFiles);
  return verifyInput(s, exactHead, {
    trustedBase: s.trustedBase,
    trustedExpectedTree: (input: Record<string, unknown>) => {
      calls.push(input);
      return mutate({
        ok: true,
        trustedBase: s.trustedBase,
        t0Commit: s.base,
        effectiveTreeOid,
        overlaidPaths: s.bookkeepingPaths,
        treeOid: s.expectedTree,
        treeEntries: treeEntries(s, s.expectedTree),
        effectiveTreeEntries: treeEntries(s, effectiveTreeOid),
        report: {
          base_commit: s.base,
          tree_oid: s.expectedTree,
          effective_tree: effectiveTreeOid,
          comparison_commit: { parent: s.base, tree: s.expectedTree, verified: true },
        },
      });
    },
    ...extra,
  });
}

describe("restructure tree hash: trusted baseline boundaries", () => {
  greenOracle(
    "CANDIDATE-U-RTREEHASH-055: a dirty trusted checkout is rejected before the gate",
    (t) => {
      withScenario((s) => {
        const calls: Record<string, unknown>[] = [];
        const out = api(t).runVerification(
          trustedInput(s, s.head(), calls, { beforeStatusCheck: "untracked-file" }),
        );
        t.expect(out.exit).toBe(2);
        t.expect(out.classification).toBe("checkout_dirty");
        t.expect(calls).toHaveLength(0);
      });
    },
  );

  greenOracle(
    "CANDIDATE-U-RTREEHASH-055(ii): an eol-only change to an overridden tracked CRLF file is dirty before the gate",
    (t) => {
      withScenario((s) => {
        const entry = s.repo.ls(s.codemodCommit)["dev/scripts/run.ps1"];
        if (!entry) throw new Error("CRLF probe file required");
        // 前提: 対象は CRLF の blob で、trusted checkout が改行設定の override をかける file である
        // (override が無ければ probe が例外を投げ、`checkout_dirty` にならない)。
        t.expect(s.repo.catBlob(entry.sha).includes(Buffer.from("\r\n"))).toBe(true);
        const calls: Record<string, unknown>[] = [];
        const out = api(t).runVerification(
          trustedInput(s, s.head(), calls, { beforeStatusCheck: "tracked-crlf-to-lf" }),
        );
        t.expect(out.exit).toBe(2);
        t.expect(out.classification).toBe("checkout_dirty");
        t.expect(calls).toHaveLength(0);
      });
    },
  );

  greenOracle(
    "CANDIDATE-U-RTREEHASH-051: the CLI --trusted-base entry reaches the composition-root gate through its dynamic import",
    (t) => {
      withScenario((s) => {
        if (!s.trustedBase) throw new Error("trusted baseline fixture required");
        const head = s.head();
        const recordDir = mkdtempSync(join(tmpdir(), "rtreehash-cli-"));
        try {
          const recordFile = join(recordDir, "record.json");
          const child = spawnSync(
            process.execPath,
            [
              "--import",
              dependencyPreload(recordDir),
              verifyScript(),
              "--base-commit",
              s.base,
              "--move-table",
              MOVE_TABLE_PATH,
              "--move-table-sha256",
              s.moveTable.sha256,
              "--codemod-commit",
              s.codemodCommit,
              "--exact-head",
              head,
              "--trusted-base",
              s.trustedBase,
              "--record-file",
              recordFile,
            ],
            {
              cwd: s.repo.dir,
              encoding: "utf8",
              windowsHide: true,
              env: {
                ...process.env,
                RTREEHASH_DEP_PARENT: pathToFileURL(join(executionRoot(), "package.json")).href,
              },
            },
          );
          // 同じ入力を、静的 import した composition root の gate で in-process に実行した結果と比べる。
          const direct = api(t).runVerification(
            verifyInput(s, head, {
              moveTable: { path: MOVE_TABLE_PATH, sha256: s.moveTable.sha256 },
              trustedBase: s.trustedBase,
              trustedExpectedTree: trustedRestructureExpectedTree,
              testCodemodPort: undefined,
            }),
          );
          const expected = JSON.parse(stableJson(direct.record ?? direct)) as Record<
            string,
            unknown
          >;
          // gate 固有の理由 (restructure-* の code) で止まり、gate 前の検査 (trusted_base_invalid・
          // checkout_dirty) や module の解決失敗では止まらない。
          t.expect(["trusted_base_invalid", "checkout_dirty"]).not.toContain(
            expected.classification,
          );
          t.expect(JSON.stringify(expected.missing)).toMatch(/restructure-/);
          t.expect(child.status).toBe(direct.exit);
          t.expect(JSON.parse(readFileSync(recordFile, "utf8"))).toEqual(expected);
          t.expect(child.stderr).toBe(`restructure-verify: ${direct.classification}\n`);
        } finally {
          rmSync(recordDir, { recursive: true, force: true });
        }
      });
    },
  );

  greenOracle(
    "CANDIDATE-U-RTREEHASH-051(iv): trusted baseline without an injected gate does not fall back",
    (t) => {
      withScenario((s) => {
        if (!s.trustedBase) throw new Error("trusted baseline fixture required");
        let legacyCalls = 0;
        const out = api(t).runVerification(
          verifyInput(s, s.head(), {
            trustedBase: s.trustedBase,
            testCodemodPort: {
              run: () => {
                legacyCalls += 1;
                return { expectedTree: s.expectedTree };
              },
            },
          }),
        );
        t.expect(out.ok).toBe(false);
        t.expect(out.exit).toBe(2);
        t.expect(out.classification).toBe("input_missing");
        t.expect(legacyCalls).toBe(0);
        t.expect(out).not.toHaveProperty("expected_tree");
        t.expect(out).not.toHaveProperty("result");
      });
    },
  );

  greenOracle(
    "CANDIDATE-U-RTREEHASH-051(v): trusted gate takes precedence over a legacy codemod port",
    (t) => {
      withScenario((s) => {
        const calls: Record<string, unknown>[] = [];
        let legacyCalls = 0;
        const out = api(t).runVerification(
          trustedInput(s, s.head(), calls, {
            testCodemodPort: {
              run: () => {
                legacyCalls += 1;
                return { expectedTree: s.expectedTree };
              },
            },
          }),
        );
        t.expect(out.ok).toBe(true);
        t.expect(legacyCalls).toBe(0);
        t.expect(calls).toHaveLength(2);
        if (out.ok) t.expect(out.result.expected_tree).toBe(s.expectedTree);
      });
    },
  );

  greenOracle(
    "CANDIDATE-U-RTREEHASH-054(vi): a trusted baseline ancestor of origin/main is accepted",
    (t) => {
      withScenario((s) => {
        if (!s.trustedBase) throw new Error("trusted baseline fixture required");
        const mainTip = s.repo.commit(
          s.repo.git(["rev-parse", `${s.trustedBase}^{tree}`]),
          [s.trustedBase],
          "newer origin main",
        );
        s.repo.updateRef("refs/remotes/origin/main", mainTip);
        const calls: Record<string, unknown>[] = [];
        const out = api(t).runVerification(trustedInput(s, s.head(), calls));
        t.expect(out.ok).toBe(true);
        t.expect(calls).toHaveLength(2);
        if (out.ok)
          t.expect((out.result.inputs as Record<string, unknown>).trusted_base).toBe(s.trustedBase);
      });
    },
  );

  greenOracle(
    "CANDIDATE-U-RTREEHASH-057(vi): a commit object cannot be substituted for a tree oid",
    (t) => {
      withScenario((s) => {
        if (!s.trustedBase) throw new Error("trusted baseline fixture required");
        const commitAsTree = s.repo.commit(s.expectedTree, [s.base], "commit supplied as tree");
        const calls: Record<string, unknown>[] = [];
        const out = api(t).runVerification(
          trustedInput(s, s.head(), calls, {}, (result) => ({
            ...result,
            treeOid: commitAsTree,
            report: {
              ...(result.report as Record<string, unknown>),
              tree_oid: commitAsTree,
              comparison_commit: { parent: s.base, tree: commitAsTree, verified: true },
            },
          })),
        );
        t.expect(out.ok).toBe(false);
        t.expect(out.exit).toBe(2);
        t.expect(out.classification).toBe("effective_tree_mismatch");
        t.expect(out.result).toBeUndefined();
        t.expect(out.record).toBeUndefined();
        t.expect(calls).toHaveLength(1);
      });
    },
  );
});
