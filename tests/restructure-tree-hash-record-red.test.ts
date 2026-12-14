import { describe } from "vitest";
import { greenOracle, redWithPreparationPair } from "./support/red-pair.ts";
import {
  api,
  canonicalJson,
  fakeRun,
  lsOf,
  MOVE_TABLE_PATH,
  RESOLUTION_PATH,
  type Scenario,
  scenario,
  sha256,
  str,
  type TreeHashOutcome,
  verifyInput,
} from "./support/restructure-tree-hash-fixture.ts";

// Issue #2238 L7 §6 一致の主張の範囲と記録 (CANDIDATE-U-RTREEHASH-040〜045)。実装は未実装の Red。

const ALL_PASS = {
  "1": "pass",
  "2": "pass",
  "3": "pass",
  "4": "pass",
  "5": "pass",
  "6": "pass",
  "7": "pass",
};
const RP_PASS = { "1": "pass", "2": "pass", "3": "pass", "4": "pass" };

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

function build(
  t: Parameters<typeof api>[0],
  s: Scenario,
  over: Record<string, unknown> = {},
): TreeHashOutcome {
  const linux = fakeRun(s);
  const result = (over.result as Record<string, unknown> | undefined) ?? linux.result;
  const linuxForResult = fakeRun(s, { result });
  const win = fakeRun(s, { result, env: { os: "win32", autocrlf: "true" } });
  return api(t).buildVerificationRecord({
    result,
    environments: [linuxForResult.environment, win.environment],
    independentChecks: ALL_PASS,
    rpChecks: RP_PASS,
    ...over,
  });
}

describe("restructure tree hash: claim scope and record (Red)", () => {
  greenOracle("CANDIDATE-U-RTREEHASH-040: a tree match alone is not success", (t) => {
    withScenario((s) => {
      t.expect(build(t, s).record.verdict).toBe("success");
      t.expect(
        build(t, s, { independentChecks: { ...ALL_PASS, "4": "fail" } }).record.verdict,
      ).toBe("failure");
      t.expect(
        build(t, s, { independentChecks: { ...ALL_PASS, "4": "not_run" } }).record.verdict,
      ).toBe("partial");
    });
  });

  greenOracle(
    "CANDIDATE-U-RTREEHASH-041: a scan leak (stale reference both sides) is a failure although the tree matches",
    (t) => {
      withScenario(
        (s) => {
          // 走査が拾わない参照: docs/y.md の旧 path への参照が期待 tree にも head にも残る。
          const r = api(t).runVerification(
            verifyInput(s, s.head(), {
              measuredIndependentChecks: {
                "1": "not_run",
                "2": "not_run",
                "3": "fail",
                "4": "not_run",
                "5": "fail",
                "6": "fail",
                "7": "not_run",
              },
            }),
          );
          t.expect(r.result.match).toBe(true);
          const checks = r.record.independent_checks;
          t.expect([checks["3"], checks["5"], checks["6"]]).toContain("fail");
          t.expect(r.record.verdict).toBe("failure");
          t.expect(r.record.verdict).not.toBe("success");
        },
        {
          files: {
            "README.md": { content: "# r\n" },
            "src/a.ts": { content: "export {};\n" },
            "docs/y.md": { content: "stale reference to src/a.ts that no scan rewrites\n" },
          },
          moves: [{ from: "src", to: "lib", kind: "dir" }],
          rewrites: {},
        },
      );
    },
  );

  greenOracle(
    "CANDIDATE-U-RTREEHASH-042: success needs every one of RP 1-4, checks 1-7, 2 envs, rerun diff 0, clean status",
    (t) => {
      withScenario((s) => {
        t.expect(build(t, s).record.verdict).toBe("success");
        for (const k of ["1", "2", "3", "4"]) {
          t.expect(
            build(t, s, { rpChecks: { ...RP_PASS, [k]: "fail" } }).record.verdict,
            `rp ${k}`,
          ).not.toBe("success");
        }
        for (const k of ["1", "2", "3", "4", "5", "6", "7"]) {
          for (const state of ["fail", "not_run"]) {
            const out = build(t, s, { independentChecks: { ...ALL_PASS, [k]: state } });
            t.expect(out.record.verdict, `check ${k} ${state}`).not.toBe("success");
          }
        }
        const linux = fakeRun(s);
        t.expect(
          build(t, s, { environments: [linux.environment] }).record.verdict,
          "single environment",
        ).not.toBe("success");
        const rerun = fakeRun(s, {
          result: { rerun_expected_tree: "f".repeat(40), rerun_diff: 1 },
        });
        const rerunOut = build(t, s, { result: rerun.result });
        t.expect(rerunOut.exit, "consistent different-hash rerun is nondeterministic").toBe(3);
        t.expect(rerunOut.classification).toBe("nondeterministic");
        t.expect(rerunOut.record).toBeUndefined();
        const inconsistentRerun = fakeRun(s, {
          result: { rerun_expected_tree: "f".repeat(40), rerun_diff: 0 },
        });
        const inconsistentWindows = fakeRun(s, {
          result: inconsistentRerun.result,
          env: { os: "win32" },
        });
        const inconsistent = build(t, s, {
          result: inconsistentRerun.result,
          environments: [inconsistentRerun.environment, inconsistentWindows.environment],
        });
        t.expect(inconsistent.exit).toBe(3);
        t.expect(inconsistent.classification).toBe("nondeterministic");
        t.expect(inconsistent.record).toBeUndefined();
        const dirty = fakeRun(s, { env: { os: "win32", status_porcelain_empty: false } });
        const dirtyOut = build(t, s, { environments: [linux.environment, dirty.environment] });
        t.expect(dirtyOut.record?.verdict).not.toBe("success");
        const repeated = build(t, s, { environments: [linux.environment, linux.environment] });
        t.expect(repeated.record.verdict).toBe("partial");
      });
    },
  );

  greenOracle(
    "CANDIDATE-U-RTREEHASH-043: the record has the L6 section 8 shape, canonical bytes, and a matching result_sha256",
    (t) => {
      withScenario((s) => {
        const out = build(t, s);
        const record = out.record;
        t.expect(Object.keys(record)).toEqual([
          "environments",
          "independent_checks",
          "kind",
          "result",
          "result_sha256",
          "schema_version",
          "verdict",
        ]);
        t.expect(record.kind).toBe("tree_hash_verification");
        t.expect(record.schema_version).toBe(1);
        t.expect(record.result_sha256).toBe(sha256(canonicalJson(record.result)));
        t.expect(out.text).toBe(canonicalJson(record));
        t.expect(str(out.text).endsWith("\n")).toBe(true);
        t.expect(str(out.text).endsWith("\n\n")).toBe(false);
        t.expect(str(out.text)).not.toContain("\r");
        const linux = fakeRun(s);
        const sameOsDifferentToolchain = fakeRun(s, {
          env: { git: "2.46.0", node: "24.0.0", autocrlf: "input" },
        });
        const forward = build(t, s, {
          environments: [linux.environment, sameOsDifferentToolchain.environment],
        });
        const reverse = build(t, s, {
          environments: [sameOsDifferentToolchain.environment, linux.environment],
        });
        t.expect(forward.text).toBe(reverse.text);
        const malformed = build(t, s, {
          result: { ...linux.result, inputs: { ...linux.result.inputs, move_table: null } },
        });
        t.expect(malformed.exit).toBe(2);
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-044: committing the record later changes neither tree nor the result",
    (t) => {
      withScenario((s) => {
        const head = s.head();
        const before = api(t).runVerification(verifyInput(s, head));
        const recordPath =
          "docs/governance/candidates/v4-roadmap/migration/issue2238-tree-hash-rehearsal-rehearsal-canary16.json";
        const recorded = s.repo.commit(
          s.repo.tree({
            ...s.expectedFiles,
            [recordPath]: { content: canonicalJson(before.record ?? {}) },
          }),
          [head],
          "record",
        );
        t.expect(Object.keys(s.repo.ls(recorded))).toContain(recordPath);
        const after = api(t).runVerification(verifyInput(s, head));
        t.expect(Object.keys(lsOf(s.repo, after.result.expected_tree))).not.toContain(recordPath);
        t.expect(Object.keys(lsOf(s.repo, after.result.actual_tree))).not.toContain(recordPath);
        t.expect(canonicalJson(after.result)).toBe(canonicalJson(before.result));
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-045: every input identifier is recorded, and a missing one blocks the record",
    (t) => {
      withScenario((s) => {
        const out = build(t, s);
        const inputs = out.record.result.inputs;
        t.expect(inputs).toEqual({
          base_commit: s.base,
          move_table: { path: MOVE_TABLE_PATH, sha256: s.moveTable.sha256 },
          resolution_table: { path: RESOLUTION_PATH, sha256: sha256("{}\n") },
          codemod_commit: s.codemodCommit,
          exact_head: s.codemodCommit,
          object_format: "sha1",
        });
        const run = api(t).runVerification(verifyInput(s, s.head()));
        t.expect(run.result.inputs.resolution_table).toEqual({
          path: RESOLUTION_PATH,
          sha256: sha256("{}\n"),
        });
        for (const key of [
          "base_commit",
          "move_table",
          "resolution_table",
          "codemod_commit",
          "exact_head",
          "object_format",
        ]) {
          const base = fakeRun(s);
          const { [key]: _omitted, ...rest } = base.result.inputs as Record<string, unknown>;
          const blocked = build(t, s, { result: { ...base.result, inputs: rest } });
          t.expect(blocked.ok, key).toBe(false);
          t.expect(blocked.record, key).toBeUndefined();
        }
      });
    },
  );
});
