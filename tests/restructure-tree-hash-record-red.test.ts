import { describe } from "vitest";
import { greenOracle, redWithPreparationPair } from "./support/red-pair.ts";
import {
  api,
  baseFiles,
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
  trustedInput,
  verifyInput,
} from "./support/restructure-tree-hash-fixture.ts";

// Issue #2238 L7 §6 一致の主張の範囲と記録 (CANDIDATE-U-RTREEHASH-040〜045)。Green 済み oracle と Red を併記する。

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

describe("restructure tree hash: claim scope and record", () => {
  greenOracle("CANDIDATE-U-RTREEHASH-040: a tree match alone is not success", (t) => {
    withScenario(
      (s) => {
        const head = s.head();
        let evidence: {
          rpChecks: typeof RP_PASS;
          environments: ReturnType<typeof fakeRun>["environment"][];
        };
        if (t.mode === "pair") {
          const linux = fakeRun(s);
          const windows = fakeRun(s, { env: { os: "win32", autocrlf: "true" } });
          evidence = { rpChecks: RP_PASS, environments: [linux.environment, windows.environment] };
        } else {
          // First obtain the digest from the actual trusted-base run. The subsequent
          // environment records must attest to that result, including exact_head and
          // the trusted-base fields added by the gate port.
          const probe = api(t).runVerification(
            trustedInput(s, head, [], {
              rpChecks: RP_PASS,
              measuredIndependentChecks: ALL_PASS,
            }),
          );
          const digest = probe.result_sha256;
          t.expect(digest).toMatch(/^[0-9a-f]{64}$/);
          t.expect(probe.environments).toHaveLength(1);
          t.expect(probe.ok).toBe(true);
          t.expect(probe.exit).toBe(0);
          t.expect(probe.record.verdict).toBe("partial");
          const linux = {
            ...probe.environment,
            os: "linux",
            autocrlf: "false",
            result_sha256: digest,
          };
          const windows = {
            ...probe.environment,
            os: "win32",
            autocrlf: "true",
            result_sha256: digest,
          };
          evidence = { rpChecks: RP_PASS, environments: [linux, windows] };
        }
        const expectVerdict = (checks: typeof ALL_PASS, expected: string): void => {
          const out = api(t).runVerification(
            trustedInput(s, head, [], {
              ...evidence,
              measuredIndependentChecks: checks,
            }),
          );
          t.expect(out.ok).toBe(expected !== "failure");
          t.expect(out.exit).toBe(expected === "failure" ? 1 : 0);
          t.expect(out.record).toBeDefined();
          if (out.record) t.expect(out.record.verdict).toBe(expected);
        };
        expectVerdict(ALL_PASS, "success");
        expectVerdict({ ...ALL_PASS, "4": "fail" }, "failure");
        expectVerdict({ ...ALL_PASS, "4": "fail", "5": "not_run" }, "failure");
        expectVerdict({ ...ALL_PASS, "4": "not_run" }, "partial");
      },
      { trustedBaseline: true },
    );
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
      withScenario(
        (s) => {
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
        },
        { trustedBaseline: true },
      );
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

  greenOracle(
    "CANDIDATE-U-RTREEHASH-044: committing the record later changes neither tree nor the result",
    (t) => {
      withScenario(
        (s) => {
          const head = s.head();
          const calls: Record<string, unknown>[] = [];
          const before = api(t).runVerification(trustedInput(s, head, calls));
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
          const after = api(t).runVerification(trustedInput(s, head, calls));
          t.expect(Object.keys(lsOf(s.repo, after.result.expected_tree))).not.toContain(recordPath);
          t.expect(Object.keys(lsOf(s.repo, after.result.actual_tree))).not.toContain(recordPath);
          t.expect(canonicalJson(after.result)).toBe(canonicalJson(before.result));
          t.expect(calls).toHaveLength(4);
          t.expect(calls.every((call) => call.trustedBase === s.trustedBase)).toBe(true);
        },
        { trustedBaseline: true },
      );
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

  greenOracle(
    "CANDIDATE-U-RTREEHASH-050/051(i): trusted generation uses the gate TE once per independent run",
    (t) => {
      withScenario(
        (s) => {
          const calls: Record<string, unknown>[] = [];
          const head = s.head();
          if (!s.trustedBase) throw new Error("trusted baseline fixture required");
          t.expect(s.repo.git(["merge-base", "--is-ancestor", s.base, s.trustedBase])).toBe("");
          t.expect(s.repo.git(["rev-parse", `${head}^`])).toBe(s.trustedBase);
          const out = api(t).runVerification(trustedInput(s, head, calls));
          t.expect(out.result.expected_tree).toBe(s.expectedTree);
          t.expect(out.result.match).toBe(true);
          t.expect(out.result.inputs).toMatchObject({
            base_commit: s.base,
            trusted_base: s.trustedBase,
            effective_tree: s.repo.tree({
              ...s.files,
              ...Object.fromEntries(
                s.bookkeepingPaths.map((path) => [path, { content: `B ${path}\n` }]),
              ),
            }),
            overlaid_paths: s.bookkeepingPaths,
          });
          t.expect(out.result.inputs).not.toHaveProperty("comparison_commit");
          t.expect(calls).toHaveLength(2);
          t.expect(calls.map((call) => call.trustedBase)).toEqual([s.trustedBase, s.trustedBase]);

          const oneRun: Record<string, unknown>[] = [];
          api(t).computeExpectedTree(trustedInput(s, s.head(), oneRun));
          t.expect(oneRun).toHaveLength(1);
        },
        { trustedBaseline: true },
      );
    },
  );

  greenOracle(
    "CANDIDATE-U-RTREEHASH-054(v): a valid-looking baseline from a side branch is rejected before the gate",
    (t) => {
      withScenario(
        (s) => {
          if (!s.trustedBase) throw new Error("trusted baseline fixture required");
          const codemodTree = s.repo.git(["rev-parse", `${s.trustedBase}^{tree}`]);
          const sideBase = s.repo.commit(codemodTree, [s.base], "side baseline");
          const calls: Record<string, unknown>[] = [];
          const head = s.head(undefined, sideBase);
          const input = {
            ...trustedInput(s, head, calls),
            trustedBase: sideBase,
            codemodCommit: sideBase,
          };
          const out = api(t).runVerification(input);
          t.expect(out.ok).toBe(false);
          t.expect(out.classification).toBe("trusted_base_invalid");
          t.expect(out.exit).toBe(2);
          t.expect(calls).toHaveLength(0);
        },
        { trustedBaseline: true },
      );
    },
  );

  greenOracle(
    "CANDIDATE-U-RTREEHASH-058: trusted generation inputs are reproducible and digest-covered",
    (t) => {
      withScenario(
        (s) => {
          const head = s.head();
          const first = api(t).runVerification(trustedInput(s, head));
          const second = api(t).runVerification(trustedInput(s, head));
          t.expect(canonicalJson(first.result)).toBe(canonicalJson(second.result));
          t.expect(first.result_sha256).toBe(second.result_sha256);
          t.expect(first.result_sha256).toBe(sha256(canonicalJson(first.result)));
          t.expect(first.result.inputs).toMatchObject({
            base_commit: s.base,
            trusted_base: s.trustedBase,
            effective_tree: s.repo.tree({
              ...s.files,
              ...Object.fromEntries(
                s.bookkeepingPaths.map((path) => [path, { content: `B ${path}\n` }]),
              ),
            }),
            overlaid_paths: s.bookkeepingPaths,
          });
        },
        { trustedBaseline: true },
      );
    },
  );

  greenOracle(
    "CANDIDATE-U-RTREEHASH-057(iv)(v): trusted baseline and T0 returned by the gate must match the request",
    (t) => {
      withScenario(
        (s) => {
          const head = s.head();
          for (const [field, wrongValue] of [
            ["trustedBase", "f".repeat(40)],
            ["t0Commit", s.trustedBase],
          ] as const) {
            const calls: Record<string, unknown>[] = [];
            const out = api(t).runVerification(
              trustedInput(s, head, calls, {}, (result) => ({ ...result, [field]: wrongValue })),
            );
            t.expect(out.ok, field).toBe(false);
            t.expect(out.exit, field).toBe(2);
            t.expect(out.classification, field).toBe("effective_tree_mismatch");
            t.expect(out.result, field).toBeUndefined();
            t.expect(out.record, field).toBeUndefined();
            t.expect(calls, field).toHaveLength(1);
          }
        },
        { trustedBaseline: true },
      );
    },
  );

  greenOracle(
    "CANDIDATE-U-RTREEHASH-061: no trusted baseline preserves legacy result bytes but cannot claim success",
    (t) => {
      withScenario((s) => {
        const legacy = fakeRun(s).result;
        const out = build(t, s);
        t.expect(canonicalJson(out.result)).toBe(canonicalJson(legacy));
        t.expect(out.result_sha256).toBe(sha256(canonicalJson(legacy)));
        t.expect(out.record.verdict).toBe("partial");
        t.expect(out.result.inputs).not.toHaveProperty("trusted_base");
        t.expect(out.result.inputs).not.toHaveProperty("effective_tree");
        t.expect(out.result.inputs).not.toHaveProperty("overlaid_paths");

        const mismatchTree = "f".repeat(40);
        const treeMismatch = build(t, s, {
          result: {
            ...legacy,
            expected_tree: mismatchTree,
            rerun_expected_tree: mismatchTree,
            match: false,
          },
        });
        t.expect(treeMismatch.record.verdict).toBe("failure");
        const failedCheck = build(t, s, {
          independentChecks: { ...ALL_PASS, "3": "fail" },
        });
        t.expect(failedCheck.record.verdict).toBe("failure");

        // 3 key がそろえば success、1 つでも欠ければ partial。
        const trustedKeys = {
          trusted_base: s.codemodCommit,
          effective_tree: s.expectedTree,
          overlaid_paths: [MOVE_TABLE_PATH],
        };
        const complete = build(t, s, {
          result: { ...legacy, inputs: { ...legacy.inputs, ...trustedKeys } },
        });
        t.expect(complete.record.verdict).toBe("success");
        for (const key of Object.keys(trustedKeys)) {
          const { [key]: _omitted, ...rest } = trustedKeys as Record<string, unknown>;
          const partial = build(t, s, {
            result: { ...legacy, inputs: { ...legacy.inputs, ...rest } },
          });
          t.expect(partial.record.verdict, key).toBe("partial");
          t.expect(partial.ok, key).toBe(true);
        }
      });
    },
  );

  greenOracle(
    "CANDIDATE-U-RTREEHASH-061: runVerification without trusted_base records the legacy result keys and stays partial",
    (t) => {
      const files = baseFiles();
      // CRLF blob は no-trust 経路の checkout を汚す (010 を参照)。互換の key と verdict だけを見るため除く。
      delete files["dev/scripts/run.ps1"];
      withScenario(
        (s) => {
          const out = api(t).runVerification(verifyInput(s, s.head()));
          t.expect(out.exit).toBe(0);
          t.expect(out.verdict).toBe("partial");
          t.expect(out.result.match).toBe(true);
          const keys =
            "base_commit codemod_commit exact_head move_table object_format resolution_table";
          t.expect(Object.keys(out.result.inputs).sort().join(" ")).toBe(keys);
          t.expect(out.result_sha256).toBe(sha256(canonicalJson(out.result)));
        },
        { files },
      );
    },
  );
});
