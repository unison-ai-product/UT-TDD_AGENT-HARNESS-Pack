import { checkOldPrefixReadiness } from "../src/schema/old-prefix-readiness.ts";
import { greenOracle } from "./support/red-pair.ts";
import {
  api,
  files,
  fixture,
  input,
  OLD_ROOT,
} from "./support/restructure-doctor-root-checkpoint-fixture.ts";

greenOracle("CANDIDATE-U-TDNROOT-019: match false alone fails", (t) => {
  const s = fixture();
  try {
    const verification = { ...s.verification, match: false };
    const result = api(t).verify({ ...input(s), verification }) as {
      ok?: boolean;
      missing?: unknown[];
      extra?: unknown[];
      duplicates?: unknown[];
      readinessFailures?: unknown[];
    };
    t.expect(result.ok).toBe(false);
    t.expect(result.missing).toEqual([]);
    t.expect(result.extra).toEqual([]);
    t.expect(result.duplicates).toEqual([]);
    t.expect(result.readinessFailures).toEqual([]);
  } finally {
    s.repo.cleanup();
  }
});

greenOracle("CANDIDATE-U-TDNROOT-019: rerun_diff alone fails", (t) => {
  const s = fixture();
  try {
    const verification = { ...s.verification, rerun_diff: 1 };
    const result = api(t).verify({ ...input(s), verification }) as {
      ok?: boolean;
      missing?: unknown[];
      extra?: unknown[];
      duplicates?: unknown[];
      readinessFailures?: unknown[];
    };
    t.expect(result.ok).toBe(false);
    t.expect(result.missing).toEqual([]);
    t.expect(result.extra).toEqual([]);
    t.expect(result.duplicates).toEqual([]);
    t.expect(result.readinessFailures).toEqual([]);
  } finally {
    s.repo.cleanup();
  }
});

greenOracle("CANDIDATE-U-TDNROOT-019: unregistered T0 residual takes fail-closed fallback", (t) => {
  const unregistered = `${OLD_ROOT}/unregistered-t0.yaml`;
  const s = fixture(undefined, [unregistered]);
  try {
    const tree = s.repo.tree(files([...s.targetPaths, s.oldResidual]));
    const head = s.repo.commit(tree, [s.codemodCommit], "remove unregistered T0 residual");
    const result = api(t).verify({
      ...input(s),
      exactHead: head,
      verification: s.verificationFor(head, tree, tree),
    }) as {
      ok?: boolean;
      readinessFailures?: unknown[];
      missing?: unknown[];
      extra?: unknown[];
    };
    t.expect(result.ok).toBe(false);
    t.expect(result.missing).toEqual([]);
    t.expect(result.extra).toEqual([]);
    t.expect(result.readinessFailures).toEqual([
      { code: "old_prefix_transitional_mismatch", prefix: `${OLD_ROOT}/` },
    ]);
  } finally {
    s.repo.cleanup();
  }
});

greenOracle(
  "CANDIDATE-U-PLACEGUARD-034: old-prefix helper rejects unregistered and missing paths",
  (t) => {
    const prefix = `${OLD_ROOT}/`;
    const trn = `${prefix}registered.yaml`;
    t.expect(
      checkOldPrefixReadiness({
        trackedFiles: [trn],
        oldPrefixes: [prefix],
        transitionalRows: [{ path: trn }],
      }),
    ).toEqual([]);
    t.expect(
      checkOldPrefixReadiness({
        trackedFiles: [`${prefix}unknown.yaml`],
        oldPrefixes: [prefix],
        transitionalRows: [{ path: trn }],
      }),
    ).toEqual([{ code: "old_prefix_populated", prefix }]);
    t.expect(
      checkOldPrefixReadiness({
        trackedFiles: [],
        oldPrefixes: [prefix],
        transitionalRows: [{ path: trn }],
      }),
    ).toEqual([{ code: "old_prefix_transitional_mismatch", prefix }]);
  },
);

greenOracle("CANDIDATE-U-PLACEGUARD-035: empty old-prefix set passes", (t) => {
  t.expect(
    checkOldPrefixReadiness({ trackedFiles: [], oldPrefixes: [], transitionalRows: [] }),
  ).toEqual([]);
});
