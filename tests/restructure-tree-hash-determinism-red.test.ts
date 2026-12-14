import { existsSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { describe } from "vitest";
import type { TestCodemodPort } from "../src/restructure/tree-hash-types.ts";
import { greenOracle, redWithPreparationPair } from "./support/red-pair.ts";
import {
  api,
  applyMoves,
  baseFiles,
  canonicalJson,
  type Files,
  fakeRun,
  GitRepo,
  type Scenario,
  scenario,
  sha256,
  str,
  verifyInput,
} from "./support/restructure-tree-hash-fixture.ts";

// Issue #2238 L7 §4 再生成の手順と決定性 (CANDIDATE-U-RTREEHASH-020〜028)。実装は未実装の Red。

function withScenario(
  body: (s: Scenario) => void,
  opts: Parameters<typeof scenario>[0] = {},
): void {
  const s = scenario(opts);
  try {
    body(s);
  } finally {
    s.repo.cleanup();
  }
}

describe("restructure tree hash: determinism (Red)", () => {
  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-020: verification runs in a separate clean checkout that is removed afterwards",
    (t) => {
      withScenario((s) => {
        const input = verifyInput(s, s.head());
        const run = api(t).runVerification(input);
        t.expect(run.exit).toBe(0);
        t.expect(run.checkoutPath).not.toBe(s.repo.dir);
        t.expect(str(run.checkoutPath).startsWith(String(input.workRoot))).toBe(true);
        t.expect(run.checkoutExistedDuringRun).toBe(true);
        t.expect(existsSync(str(run.checkoutPath))).toBe(false);
      });
    },
  );

  greenOracle(
    "CANDIDATE-U-RTREEHASH-021: a dirty checkout is checkout_dirty (exit 2), never success",
    (t) => {
      withScenario((s) => {
        const run = api(t).runVerification(
          verifyInput(s, s.head(), { beforeStatusCheck: "untracked-file" }),
        );
        t.expect(run.exit).toBe(2);
        t.expect(run.classification).toBe("checkout_dirty");
        t.expect(run.verdict).not.toBe("success");
        const aggregated = api(t).verifyDeterminism({
          runs: [
            fakeRun(s, { env: { status_porcelain_empty: false } }),
            fakeRun(s, { env: { os: "win32" } }),
          ],
        });
        t.expect(aggregated.exit).toBe(2);
        t.expect(aggregated.classification).toBe("checkout_dirty");
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-022: rerun in another temp directory gives diff 0 and identical bytes",
    (t) => {
      withScenario((s) => {
        const head = s.head();
        const first = api(t).runVerification(verifyInput(s, head));
        const second = api(t).runVerification(verifyInput(s, head));
        t.expect(first.result.expected_tree).toBe(second.result.expected_tree);
        t.expect(first.result.rerun_diff).toBe(0);
        t.expect(canonicalJson(first.result)).toBe(canonicalJson(second.result));
        t.expect(first.result_sha256).toBe(sha256(canonicalJson(first.result)));
        t.expect(first.result_sha256).toBe(second.result_sha256);
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-023: a second run that differs is nondeterministic (exit 3, rerun_diff 1)",
    (t) => {
      withScenario((s) => {
        const run = api(t).runVerification(
          verifyInput(s, s.head(), {
            testCodemodPort: {
              run: ({ repoDir, runNumber }: Parameters<TestCodemodPort["run"]>[0]) => {
                const rewrites =
                  runNumber === 2 ? { ...s.rewrites, "lib/a.ts": "different blob\n" } : s.rewrites;
                const files = Object.fromEntries(
                  Object.entries(s.files).map(([path, spec]) => [path, { ...spec }]),
                );
                const expected = applyMoves(files, s.moves, rewrites);
                const tree = new GitRepo(repoDir).tree(expected);
                return { expectedTree: tree, rewrittenFiles: Object.keys(rewrites) };
              },
            },
          }),
        );
        t.expect(run.exit).toBe(3);
        t.expect(run.classification).toBe("nondeterministic");
        t.expect(run.result.rerun_diff).toBe(1);
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-024: environments disagreeing on result is nondeterministic; evidence differences are ignored",
    (t) => {
      withScenario((s) => {
        const other = "e".repeat(40);
        const bad = api(t).verifyDeterminism({
          runs: [
            fakeRun(s),
            fakeRun(s, { result: { expected_tree: other }, env: { os: "win32" } }),
          ],
        });
        t.expect(bad.exit).toBe(3);
        t.expect(bad.classification).toBe("nondeterministic");
        t.expect(
          bad.environments.map((e: { result_sha256: string }) => e.result_sha256),
        ).toHaveLength(2);
        const good = api(t).verifyDeterminism({
          runs: [
            fakeRun(s),
            fakeRun(s, { env: { os: "win32", git: "2.50.0", node: "24.0.0", autocrlf: "true" } }),
          ],
        });
        t.expect(good.classification).toBeUndefined();
        t.expect(good.result.expected_tree).toBe(s.expectedTree);
      });
    },
  );

  greenOracle("CANDIDATE-U-RTREEHASH-025: a single environment is partial, never success", (t) => {
    withScenario((s) => {
      const out = api(t).verifyDeterminism({ runs: [fakeRun(s)] });
      t.expect(out.verdict).toBe("partial");
      t.expect(out.verdict).not.toBe("success");
    });
  });

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-026: environment values live only in environments, never in result",
    (t) => {
      withScenario((s) => {
        const input = verifyInput(s, s.head());
        const run = api(t).runVerification(input);
        const resultText = canonicalJson(run.result);
        const evidenceText = canonicalJson(run.environment);
        for (const needle of [
          s.repo.dir,
          String(input.workRoot),
          tmpdir(),
          hostname(),
          str(run.codemodGeneratedCommit) || "no-such-commit",
        ]) {
          t.expect(resultText).not.toContain(needle);
          t.expect(evidenceText).not.toContain(needle);
        }
        for (const key of ["os", "git", "node", "autocrlf", "status_porcelain_empty"]) {
          t.expect(Object.keys(run.result)).not.toContain(key);
          t.expect(Object.keys(run.environment)).toContain(key);
        }
        const again = api(t).runVerification(verifyInput(s, s.head()));
        t.expect(canonicalJson(again.result)).toBe(resultText);
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-027: commit SHAs (author, date, message) are not compared",
    (t) => {
      withScenario((s) => {
        const headA = s.repo.commit(s.expectedTree, [s.codemodCommit], "message A");
        const headB = s.repo.commit(s.expectedTree, [s.base, s.codemodCommit], "message B (merge)");
        t.expect(headA).not.toBe(headB);
        t.expect(api(t).runVerification(verifyInput(s, headA)).exit).toBe(0);
        t.expect(api(t).runVerification(verifyInput(s, headB)).exit).toBe(0);
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-028: LC_ALL does not change the tree or the byte-ascending report order",
    (t) => {
      const files: Files = {
        ...baseFiles(),
        "Z.txt": { content: "z\n" },
        "a.txt": { content: "a\n" },
        "B.txt": { content: "b\n" },
        "docs/é.md": { content: "e\n" },
        "docs/e.md": { content: "e2\n" },
      };
      withScenario(
        (s) => {
          const head = s.head((f) => {
            for (const p of ["Z.txt", "a.txt", "B.txt", "docs/é.md", "docs/e.md"]) {
              f[p] = { content: `${String((f[p] as { content: string }).content)}changed\n` };
            }
          });
          const orders = new Set<string>();
          const trees = new Set<string>();
          for (const lc of ["C", "en_US.UTF-8", "ja_JP.UTF-8"]) {
            const run = api(t).runVerification(verifyInput(s, head, { env: { LC_ALL: lc } }));
            trees.add(run.result?.expected_tree);
            const paths: string[] = (run.result?.mismatch?.entries ?? []).map(
              (e: { path: string }) => e.path,
            );
            const sorted = [...paths].sort((x, y) =>
              Buffer.compare(Buffer.from(x), Buffer.from(y)),
            );
            t.expect(paths).toEqual(sorted);
            orders.add(paths.join("|"));
          }
          t.expect([...trees]).toEqual([s.expectedTree]);
          t.expect(orders.size).toBe(1);
        },
        { files },
      );
    },
  );
});
