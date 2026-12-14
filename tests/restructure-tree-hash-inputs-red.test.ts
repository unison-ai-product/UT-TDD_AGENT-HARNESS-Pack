import { describe, expect, it } from "vitest";
import { greenOracle, redWithPreparationPair } from "./support/red-pair.ts";
import {
  api,
  GitRepo,
  type Scenario,
  scenario,
  verifyInput,
} from "./support/restructure-tree-hash-fixture.ts";

// Issue #2238 L7 §2 入力と前提の検査 (CANDIDATE-U-RTREEHASH-001〜006)。実装 (src/restructure/tree-hash.ts) は未実装の Red。

function withScenario(body: (s: Scenario) => void): void {
  const s = scenario();
  try {
    body(s);
  } finally {
    s.repo.cleanup();
  }
}

const ABSENT = "a".repeat(40);

describe("restructure tree hash: inputs (Red)", () => {
  greenOracle("CANDIDATE-U-RTREEHASH-001: a missing object is input_missing (exit 2)", (t) => {
    withScenario((s) => {
      const head = s.head();
      for (const missing of ["baseCommit", "codemodCommit", "exactHead"] as const) {
        const input = verifyInput(s, head, { [missing]: ABSENT });
        const result = api(t).checkVerificationInputs(input);
        t.expect(result.ok).toBe(false);
        t.expect(result.classification).toBe("input_missing");
        t.expect(result.exit).toBe(2);
        t.expect(result.missing).toBe(missing);
        const run = api(t).runVerification(input);
        t.expect(run.exit).toBe(2);
        t.expect(run.result?.expected_tree).toBeUndefined();
      }
    });
  });

  greenOracle("CANDIDATE-U-RTREEHASH-002: exact head accepts only a 40-hex SHA", (t) => {
    withScenario((s) => {
      const head = s.head();
      s.repo.git(["branch", "rehearsal", head]);
      for (const bad of ["rehearsal", "HEAD", "HEAD~1", head.slice(0, 10)]) {
        const result = api(t).checkVerificationInputs(verifyInput(s, bad));
        t.expect(result.classification, `exactHead=${bad}`).toBe("input_missing");
        t.expect(result.exit).toBe(2);
      }
      const ok = api(t).checkVerificationInputs(verifyInput(s, head));
      t.expect(ok.ok).toBe(true);
    });
  });

  greenOracle("CANDIDATE-U-RTREEHASH-003: base must be an ancestor of exact head", (t) => {
    withScenario((s) => {
      const unrelated = s.repo.commit(s.repo.tree({ "other.txt": { content: "o\n" } }), []);
      const result = api(t).checkVerificationInputs(verifyInput(s, unrelated));
      t.expect(result.classification).toBe("base_not_ancestor_of_head");
      t.expect(result.exit).toBe(2);
    });
  });

  it("CANDIDATE-U-RTREEHASH-004: SHA-256 object format is unsupported", (ctx) => {
    let repo: GitRepo | undefined;
    try {
      try {
        repo = GitRepo.init(["--object-format=sha256"]);
      } catch {
        ctx.skip();
      }
      if (!repo) return;
      const result = api({ expect, mode: "red" }).checkVerificationInputs({
        repoDir: repo.dir,
        baseCommit: "b".repeat(64),
        codemodCommit: "c".repeat(64),
        exactHead: "d".repeat(64),
        moveTable: { path: "moves.json", sha256: "e".repeat(64) },
      });
      expect(result.classification).toBe("object_format_unsupported");
      expect(result.exit).toBe(2);
    } finally {
      repo?.cleanup();
    }
  });

  greenOracle(
    "CANDIDATE-U-RTREEHASH-005: an invalid move table is table_invalid with the rule number",
    (t) => {
      withScenario((s) => {
        const head = s.head();
        const doc = s.moveTable.doc;
        const mutations: Array<Record<string, unknown>> = [
          { ...doc, base_commit: ABSENT },
          { ...doc, moves: [...doc.moves, { ...doc.moves[0] }] },
          { ...doc, moves: [{ from: "no/such/path.ts", to: "lib/z.ts", kind: "file" }] },
          { ...doc, moves: [{ from: "src/b.ts", to: "README.md", kind: "file" }] },
        ];
        for (const mutated of mutations) {
          const input = verifyInput(s, head, { moveTable: { ...s.moveTable, doc: mutated } });
          const result = api(t).checkVerificationInputs(input);
          t.expect(result.classification).toBe("table_invalid");
          t.expect(result.exit).toBe(2);
          t.expect(Number.isInteger(result.rule) && result.rule >= 1 && result.rule <= 7).toBe(
            true,
          );
          t.expect(api(t).runVerification(input).result?.expected_tree).toBeUndefined();
        }
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-006: a stopped codemod is codemod_stopped (exit 4) and never compared",
    (t) => {
      withScenario((s) => {
        const head = s.head();
        for (const stop of ["blocked_binary", "resolution_stale"]) {
          const run = api(t).runVerification(
            verifyInput(s, head, { testCodemodPort: { run: () => ({ stop }) } }),
          );
          t.expect(run.exit).toBe(4);
          t.expect(run.classification).toBe("codemod_stopped");
          t.expect(run.codemodClassification).toBe(stop);
          t.expect(run.result?.expected_tree).toBeUndefined();
          t.expect(run.result?.match).toBeUndefined();
        }
      });
    },
  );
});
