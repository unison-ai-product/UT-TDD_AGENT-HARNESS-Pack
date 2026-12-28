import { describe } from "vitest";
import { comparePathMultisets } from "../src/restructure/doctor-test-design-naming-root-checkpoint.ts";
import { greenOracle } from "./support/red-pair.ts";
import {
  api,
  files,
  fixture,
  input,
  MOVE_TABLE_PATH,
  OLD_ROOT,
  sha256,
  TARGET_ROOT,
} from "./support/restructure-doctor-root-checkpoint-fixture.ts";

describe("④-B exact-head naming root path multiset", () => {
  // 012(c) is covered in Green by injecting a duplicate into the internal comparator; no public input is added.
  greenOracle("CANDIDATE-U-TDNROOT-019: 4A-exit binds the approved exact HEAD and passes", (t) => {
    const s = fixture();
    try {
      const result = api(t).verify(input(s)) as {
        ok?: boolean;
        expected?: unknown[];
        actual?: unknown[];
        binding?: Record<string, unknown>;
      };
      t.expect(result.ok).toBe(true);
      const expected = [{ path: s.targetPaths[0], count: 1 }];
      t.expect(result.expected).toEqual(expected);
      t.expect(result.actual).toEqual(expected);
      t.expect(result.binding).toEqual({
        checkpoint: "4A-exit",
        exactHead: s.head,
        t0Commit: s.base,
        moveTableSha256: s.tableSha256,
        expectedTree: s.expectedTree,
      });
    } finally {
      s.repo.cleanup();
    }
  });

  greenOracle("CANDIDATE-U-TDNROOT-019: 4C-entry passes at its own exact HEAD", (t) => {
    const s = fixture();
    const entryHead = s.repo.commit(
      s.repo.tree(files([...s.targetPaths, s.oldResidual])),
      [s.codemodCommit],
      "4C entry exact head",
    );
    try {
      const result = api(t).verify({
        ...input(s, "4C-entry"),
        exactHead: entryHead,
        verification: s.verificationFor(entryHead, s.expectedTree),
      }) as {
        ok?: boolean;
        binding?: Record<string, unknown>;
        expected?: unknown[];
        actual?: unknown[];
      };
      t.expect(result.ok).toBe(true);
      const expected = [{ path: s.targetPaths[0], count: 1 }];
      t.expect(result.expected).toEqual(expected);
      t.expect(result.actual).toEqual(expected);
      t.expect(result.binding).toEqual({
        checkpoint: "4C-entry",
        exactHead: entryHead,
        t0Commit: s.base,
        moveTableSha256: s.tableSha256,
        expectedTree: s.expectedTree,
      });
      t.expect(result.binding?.checkpoint).toBe("4C-entry");
      t.expect(result.binding?.exactHead).toBe(entryHead);
    } finally {
      s.repo.cleanup();
    }
  });

  greenOracle(
    "CANDIDATE-U-TDNROOT-010: a missing expected document fails with its path count",
    (t) => {
      const s = fixture();
      try {
        const tree = s.repo.tree(files([s.oldResidual]));
        const head = s.repo.commit(tree, [s.codemodCommit], "missing expected path");
        const result = api(t).verify({
          ...input(s),
          exactHead: head,
          verification: s.verificationFor(head, tree, tree),
        }) as {
          ok?: boolean;
          missing?: unknown[];
          extra?: unknown[];
          duplicates?: unknown[];
          readinessFailures?: unknown[];
        };
        t.expect(result.ok).toBe(false);
        t.expect(result.missing).toEqual([{ path: s.targetPaths[0], count: 1 }]);
        t.expect(result.extra).toEqual([]);
        t.expect(result.duplicates).toEqual([]);
        t.expect(result.readinessFailures).toEqual([]);
      } finally {
        s.repo.cleanup();
      }
    },
  );

  greenOracle("CANDIDATE-U-TDNROOT-012(c): duplicate traversal entries are detected", (t) => {
    const path = `${TARGET_ROOT}/L10-new/L10-sample-test-design.md`;
    const repeatedActual = comparePathMultisets([path], [path, path]);
    t.expect(repeatedActual.duplicates).toEqual([{ path, count: 2 }]);
    t.expect(repeatedActual.extra).toEqual([{ path, count: 1 }]);
    const repeatedExpected = comparePathMultisets([path, path], [path, path]);
    t.expect(repeatedExpected.missing).toEqual([]);
    t.expect(repeatedExpected.extra).toEqual([]);
    t.expect(repeatedExpected.duplicates).toEqual([
      { path, count: 2 },
      { path, count: 2 },
    ]);
    t.expect(repeatedExpected.ok).toBe(false);
  });

  greenOracle("CANDIDATE-U-TDNROOT-010: an extra document fails with its path count", (t) => {
    const s = fixture();
    try {
      const extra = `${TARGET_ROOT}/L10-new/L10-extra-test-design.md`;
      const tree = s.repo.tree(files([...s.targetPaths, extra, s.oldResidual]));
      const head = s.repo.commit(tree, [s.codemodCommit], "extra unexpected path");
      const result = api(t).verify({
        ...input(s),
        exactHead: head,
        verification: s.verificationFor(head, tree, tree),
      }) as {
        ok?: boolean;
        missing?: unknown[];
        extra?: unknown[];
        duplicates?: unknown[];
        readinessFailures?: unknown[];
      };
      t.expect(result.ok).toBe(false);
      t.expect(result.missing).toEqual([]);
      t.expect(result.extra).toEqual([{ path: extra, count: 1 }]);
      t.expect(result.missing).toEqual([]);
      t.expect(result.duplicates).toEqual([]);
      t.expect(result.readinessFailures).toEqual([]);
    } finally {
      s.repo.cleanup();
    }
  });

  greenOracle(
    "CANDIDATE-U-TDNROOT-011: same-count path substitution reports missing and extra",
    (t) => {
      const s = fixture();
      try {
        const replacement = `${TARGET_ROOT}/L10-new/L10-replacement-test-design.md`;
        const tree = s.repo.tree(files([replacement, s.oldResidual]));
        const head = s.repo.commit(tree, [s.codemodCommit], "same-count substitution");
        const result = api(t).verify({
          ...input(s),
          exactHead: head,
          verification: s.verificationFor(head, tree, tree),
        }) as {
          ok?: boolean;
          missing?: unknown[];
          extra?: unknown[];
          duplicates?: unknown[];
          readinessFailures?: unknown[];
        };
        t.expect(result.ok).toBe(false);
        t.expect(result.missing).toEqual([{ path: s.targetPaths[0], count: 1 }]);
        t.expect(result.extra).toEqual([{ path: replacement, count: 1 }]);
        t.expect(result.duplicates).toEqual([]);
        t.expect(result.readinessFailures).toEqual([]);
      } finally {
        s.repo.cleanup();
      }
    },
  );

  greenOracle(
    "CANDIDATE-U-TDNROOT-019: old-root residual multiset is separate and readiness is enforced",
    (t) => {
      const s = fixture();
      try {
        const result = api(t).verify(input(s)) as {
          ok?: boolean;
          residual?: unknown[];
          actual?: unknown[];
        };
        t.expect(result.residual).toEqual([{ path: s.oldResidual, count: 1 }]);
        t.expect(result.actual).toEqual([{ path: s.targetPaths[0], count: 1 }]);
        const blocked = api(t).verify({
          ...input(s),
          readiness: { ok: false, failures: [{ code: "old_prefix_transitional_mismatch" }] },
        }) as { ok?: boolean };
        t.expect(blocked.ok).toBe(false);
      } finally {
        s.repo.cleanup();
      }
    },
  );

  greenOracle("CANDIDATE-U-TDNROOT-014: missing T0 TRN residual fails readiness alone", (t) => {
    const s = fixture();
    try {
      const tree = s.repo.tree(files(s.targetPaths));
      const head = s.repo.commit(tree, [s.codemodCommit], "missing transitional residual");
      const result = api(t).verify({
        ...input(s),
        exactHead: head,
        verification: s.verificationFor(head, tree, tree),
      }) as { ok?: boolean; missing?: unknown[]; extra?: unknown[]; readinessFailures?: unknown[] };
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

  greenOracle("CANDIDATE-U-TDNROOT-016: unregistered old-root file fails readiness alone", (t) => {
    const s = fixture();
    try {
      const unregistered = `${OLD_ROOT}/unregistered-fixture.yaml`;
      const tree = s.repo.tree(files([...s.targetPaths, s.oldResidual, unregistered]));
      const head = s.repo.commit(tree, [s.codemodCommit], "unregistered old-root file");
      const result = api(t).verify({
        ...input(s),
        exactHead: head,
        verification: s.verificationFor(head, tree, tree),
      }) as { ok?: boolean; missing?: unknown[]; extra?: unknown[]; readinessFailures?: unknown[] };
      t.expect(result.ok).toBe(false);
      t.expect(result.missing).toEqual([]);
      t.expect(result.extra).toEqual([]);
      t.expect(result.readinessFailures).toEqual([
        { code: "old_prefix_populated", prefix: `${OLD_ROOT}/` },
      ]);
    } finally {
      s.repo.cleanup();
    }
  });

  greenOracle("CANDIDATE-U-TDNROOT-019: an existing unapproved T0 binding fails", (t) => {
    const s = fixture();
    try {
      const result = api(t).verify({ ...input(s), t0Commit: s.codemodCommit }) as {
        ok?: boolean;
      };
      t.expect(result.ok).toBe(false);
    } finally {
      s.repo.cleanup();
    }
  });

  greenOracle("CANDIDATE-U-TDNROOT-019: unreadable exact HEAD fails independently", (t) => {
    const s = fixture();
    try {
      const unreadable = "f".repeat(40);
      const verification = s.verificationFor(unreadable, s.expectedTree);
      const result = api(t).verify({ ...input(s), exactHead: unreadable, verification }) as {
        ok?: boolean;
      };
      t.expect(result.ok).toBe(false);
    } finally {
      s.repo.cleanup();
    }
  });

  greenOracle("CANDIDATE-U-TDNROOT-019: move table digest mismatch fails", (t) => {
    const s = fixture();
    try {
      const result = api(t).verify({
        ...input(s),
        moveTable: { path: MOVE_TABLE_PATH, sha256: "0".repeat(64) },
      }) as { ok?: boolean };
      t.expect(result.ok).toBe(false);
    } finally {
      s.repo.cleanup();
    }
  });

  greenOracle("CANDIDATE-U-TDNROOT-019: expected tree mismatch fails", (t) => {
    const s = fixture();
    try {
      const result = api(t).verify({
        ...input(s),
        verification: { ...s.verification, expected_tree: "f".repeat(40) },
      }) as { ok?: boolean };
      t.expect(result.ok).toBe(false);
    } finally {
      s.repo.cleanup();
    }
  });

  greenOracle("CANDIDATE-U-TDNROOT-019: invalid checkpoint fails", (t) => {
    const s = fixture();
    try {
      const result = api(t).verify({ ...input(s), checkpoint: "4A" }) as { ok?: boolean };
      t.expect(result.ok).toBe(false);
    } finally {
      s.repo.cleanup();
    }
  });

  greenOracle(
    "CANDIDATE-U-TDNROOT-019: T0 must be ancestor of both codemod and exact HEAD",
    (t) => {
      const s = fixture();
      try {
        const orphanCodemod = s.repo.commit(s.repo.tree(s.codemodFiles), [], "orphan codemod");
        const orphanVerification = {
          ...s.verification,
          inputs: { ...s.verification.inputs, codemod_commit: orphanCodemod },
        };
        const orphanCodemodResult = api(t).verify({
          ...input(s),
          codemodCommit: orphanCodemod,
          verification: orphanVerification,
        }) as { ok?: boolean };
        t.expect(orphanCodemodResult.ok).toBe(false);

        const orphanHead = s.repo.commit(s.expectedTree, [], "orphan exact HEAD");
        const orphanHeadVerification = s.verificationFor(orphanHead, s.expectedTree);
        const orphanHeadResult = api(t).verify({
          ...input(s),
          exactHead: orphanHead,
          verification: orphanHeadVerification,
        }) as { ok?: boolean };
        t.expect(orphanHeadResult.ok).toBe(false);
      } finally {
        s.repo.cleanup();
      }
    },
  );

  greenOracle("CANDIDATE-U-TDNROOT-019: evidence from another exact HEAD cannot be reused", (t) => {
    const s = fixture();
    try {
      const laterHead = s.repo.commit(s.expectedTree, [s.codemodCommit], "later exact head");
      const result = api(t).verify({ ...input(s), exactHead: laterHead }) as { ok?: boolean };
      t.expect(result.ok).toBe(false);
    } finally {
      s.repo.cleanup();
    }
  });

  greenOracle("CANDIDATE-U-TDNROOT-012(a): empty expected and actual sets fail", (t) => {
    const s = fixture([]);
    try {
      const result = api(t).verify(input(s)) as { ok?: boolean };
      t.expect(result.ok).toBe(false);
    } finally {
      s.repo.cleanup();
    }
  });

  greenOracle(
    "CANDIDATE-U-TDNROOT-012(b): two sources mapped to one target fail as duplicate",
    (t) => {
      const first = `${OLD_ROOT}/L9-old/L10-first-test-design.md`;
      const second = `${OLD_ROOT}/L9-old/L10-second-test-design.md`;
      const s = fixture([first, second]);
      try {
        const shared = `${TARGET_ROOT}/L10-new/L10-same-test-design.md`;
        const table = {
          schema_version: 1,
          base_commit: s.base,
          moves: [
            { from: first, to: shared, kind: "file" },
            { from: second, to: shared, kind: "file" },
          ],
        };
        const bytes = Buffer.from(`${JSON.stringify(table)}\n`);
        const codemodCommit = s.repo.commit(
          s.repo.tree({
            ...files([first, second, s.oldResidual]),
            [MOVE_TABLE_PATH]: { content: bytes },
          }),
          [s.base],
          "duplicate destination table",
        );
        const tree = s.repo.tree(files([shared, s.oldResidual]));
        const head = s.repo.commit(tree, [codemodCommit], "duplicate destination result");
        const verification = s.verificationFor(head, tree);
        verification.expected_tree = tree;
        verification.rerun_expected_tree = tree;
        verification.inputs.codemod_commit = codemodCommit;
        verification.inputs.move_table = { path: MOVE_TABLE_PATH, sha256: sha256(bytes) };
        const result = api(t).verify({
          ...input(s),
          codemodCommit,
          moveTable: verification.inputs.move_table,
          exactHead: head,
          verification,
        }) as { ok?: boolean; duplicates?: unknown[] };
        t.expect(result.ok).toBe(false);
        t.expect(result.duplicates).toContainEqual({ path: shared, count: 2 });
      } finally {
        s.repo.cleanup();
      }
    },
  );

  greenOracle(
    "CANDIDATE-U-TDNROOT-012(d): equal totals with a missing and extra path fail",
    (t) => {
      const s = fixture();
      try {
        const extra = `${TARGET_ROOT}/L10-new/L10-extra-test-design.md`;
        const tree = s.repo.tree(files([extra, s.oldResidual]));
        const head = s.repo.commit(tree, [s.codemodCommit], "equal count mismatch");
        const result = api(t).verify({
          ...input(s),
          exactHead: head,
          verification: s.verificationFor(head, tree, tree),
        }) as { ok?: boolean; missing?: unknown[]; extra?: unknown[] };
        t.expect(result.ok).toBe(false);
        t.expect(result.missing).toEqual([{ path: s.targetPaths[0], count: 1 }]);
        t.expect(result.extra).toEqual([{ path: extra, count: 1 }]);
      } finally {
        s.repo.cleanup();
      }
    },
  );
});
