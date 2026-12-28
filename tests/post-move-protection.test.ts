import { describe, expect, it } from "vitest";
import {
  loadPlacement,
  type MoveTable,
  moveTable,
  type ProtectionPaths,
} from "./support/placement-guard-fixtures.ts";

/*
 * Contract-first Red (Issue #2339, L6 placement-guard §5, L7 CANDIDATE-U-PLACEGUARD-025..037).
 * Green (Issue #2339): the subject module now exists and these cases run as plain `it`.
 * 035 here is the fixture version; its real-repo part and the U-DPROT-027..030 rerun of 037 are deferred (L7 section 6).
 */

type Derived = ({ ok: true } & ProtectionPaths) | { ok: false; code: string; prefix: string };
interface Readiness {
  ok: boolean;
  failures: { code: string; prefix: string }[];
}
interface Api {
  derivePostMovePaths(input: { current: ProtectionPaths; moveTable: MoveTable }): Derived;
  checkPostMoveProtectionReady(input: {
    derived: ProtectionPaths;
    structureDoc: string;
    trackedFiles: readonly string[];
    oldPrefixes: readonly string[];
  }): Readiness;
}
const load = () => loadPlacement<Api>("post-move-protection");

const CURRENT: ProtectionPaths = {
  implementation: ["src/", "dev/scripts/"],
  protected: ["docs/design/", "docs/test-design/"],
};
const TABLE = moveTable([
  { from: "docs/design", to: "spec/design", kind: "dir" },
  { from: "docs/test-design", to: "spec/test-design", kind: "dir" },
  { from: "src", to: "product", kind: "dir" },
]);
const sorted = (v: readonly string[]) => [...v].sort();

function structureDoc(paths: ProtectionPaths, order: "asc" | "desc" = "asc"): string {
  const rows = (v: readonly string[]) =>
    (order === "asc" ? sorted(v) : sorted(v).reverse()).map((p) => `| \`${p}\` | x |`).join("\n");
  return [
    "| 判定 path (どれか 1 つを変える PR が実装 PR) | 対応する置き場所 |",
    "|----------|--------|",
    rows(paths.implementation),
    "",
    "| 保護 path (実装 PR では既存ファイルの変更・削除・rename を拒否) | 対応する置き場所 |",
    "|----------|--------|",
    rows(paths.protected),
    "",
  ].join("\n");
}
const NEW_PATHS: ProtectionPaths = {
  implementation: ["product/", "dev/scripts/"],
  protected: ["spec/design/", "spec/test-design/"],
};
const POST_FILES = [
  "product/a.ts",
  "dev/scripts/b.sh",
  "spec/design/harness/x.md",
  "spec/test-design/harness/y.md",
];

describe("post-move design protection (f): derive", () => {
  it("CANDIDATE-U-PLACEGUARD-025: prefixes equal to a dir move are rewritten", async () => {
    const api = await load();
    const r = api.derivePostMovePaths({ current: CURRENT, moveTable: TABLE });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(sorted(r.implementation)).toEqual(sorted(NEW_PATHS.implementation));
      expect(sorted(r.protected)).toEqual(sorted(NEW_PATHS.protected));
    }
  });

  it("CANDIDATE-U-PLACEGUARD-026: a descendant prefix keeps its tail under the new root", async () => {
    const api = await load();
    const r = api.derivePostMovePaths({
      current: { implementation: ["src/"], protected: ["docs/design/harness/"] },
      moveTable: TABLE,
    });
    expect(r).toMatchObject({ ok: true, protected: ["spec/design/harness/"] });
  });

  it("CANDIDATE-U-PLACEGUARD-027: untouched prefixes and an empty table leave current unchanged", async () => {
    const api = await load();
    const frozen = JSON.stringify(CURRENT);
    const untouched = api.derivePostMovePaths({
      current: CURRENT,
      moveTable: moveTable([{ from: "lib", to: "core", kind: "dir" }]),
    });
    const empty = api.derivePostMovePaths({ current: CURRENT, moveTable: moveTable([]) });
    for (const r of [untouched, empty]) {
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(sorted(r.implementation)).toEqual(sorted(CURRENT.implementation));
        expect(sorted(r.protected)).toEqual(sorted(CURRENT.protected));
      }
    }
    expect(JSON.stringify(CURRENT)).toBe(frozen);
  });

  it("CANDIDATE-U-PLACEGUARD-028: a dir moving out of a prefix yields its target; the prefix is not kept", async () => {
    const api = await load();
    const r = api.derivePostMovePaths({
      current: { implementation: ["src/"], protected: ["docs/design/"] },
      moveTable: moveTable([{ from: "src/cli", to: "product/cli", kind: "dir" }]),
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(sorted(r.implementation)).toEqual(["product/cli/"]);
  });

  it("CANDIDATE-U-PLACEGUARD-029: a file moving out of a protected prefix is prefix_split", async () => {
    const api = await load();
    const r = api.derivePostMovePaths({
      current: CURRENT,
      moveTable: moveTable([{ from: "docs/design/x.md", to: "dev/x.md", kind: "file" }]),
    });
    expect(r).toEqual({ ok: false, code: "prefix_split", prefix: "docs/design/" });
  });

  it("CANDIDATE-U-PLACEGUARD-030: result is independent of move order", async () => {
    const api = await load();
    const a = api.derivePostMovePaths({ current: CURRENT, moveTable: TABLE });
    const b = api.derivePostMovePaths({
      current: CURRENT,
      moveTable: moveTable([...TABLE.moves].reverse()),
    });
    const c = api.derivePostMovePaths({ current: CURRENT, moveTable: TABLE });
    expect(b).toEqual(a);
    expect(c).toEqual(a);
  });
});

describe("post-move design protection (f): split membership and transition inventory", () => {
  const fileMoves = [
    {
      from: "docs/test-design/harness/L7-a.md",
      to: "dev/docs/test-design/harness/L7-unit/L7-a.md",
      kind: "file" as const,
    },
    {
      from: "docs/test-design/harness/L8-b.md",
      to: "dev/docs/test-design/harness/L9-integration/L8-b.md", // v3.1 の番号を残した file 名
      kind: "file" as const,
    },
  ];
  const targets = fileMoves.map((move) => move.to).sort();
  const target0 = targets[0] ?? "missing-target.md";
  const residual0 = "docs/test-design/harness/proposal-document-coverage-routing.md";
  const residual1 = "docs/test-design/harness/resource-kernel-fixture-manifest.yaml";
  const oldRows = [residual0, residual1];
  const extendedApi = () =>
    loadPlacement<{
      derivePostMovePaths(input: { current: ProtectionPaths; moveTable: MoveTable }): {
        implementation: string[];
        protected: string[];
        protectedFileTargets?: readonly string[];
        protectedDirectoryTargets?: readonly string[];
      };
      checkPostMoveProtectionReady(input: {
        derived: ProtectionPaths & {
          protectedFileTargets?: readonly string[];
          protectedDirectoryTargets?: readonly string[];
        };
        structureDoc: string;
        trackedFiles: readonly string[];
        oldPrefixes: readonly string[];
        transitionalRows?: readonly { path: string }[];
        dualRootPaths?: ProtectionPaths;
        protectedMovedFiles?: readonly string[];
      }): Readiness;
    }>("post-move-protection");

  it("CANDIDATE-U-PLACEGUARD-042: enforces exact target membership and allows registered old residuals", async () => {
    const api = await extendedApi();
    const current = { implementation: ["src/"], protected: ["docs/test-design/"] };
    const derived = api.derivePostMovePaths({
      current,
      moveTable: moveTable(fileMoves),
    });
    const base = {
      derived,
      structureDoc: structureDoc(current),
      oldPrefixes: ["docs/test-design/"],
      transitionalRows: oldRows.map((path) => ({ path })),
      dualRootPaths: {
        implementation: ["src/"],
        protected: ["docs/test-design/", "dev/docs/test-design/"],
      },
    };
    expect(
      api.checkPostMoveProtectionReady({
        ...base,
        trackedFiles: ["src/a.ts", ...targets, ...oldRows],
      }),
    ).toMatchObject({ ok: true });
    for (const trackedFiles of [
      ["src/a.ts", ...targets, ...oldRows, "dev/docs/test-design/extra.md"],
      ["src/a.ts", target0, residual0, residual1],
    ])
      expect(api.checkPostMoveProtectionReady({ ...base, trackedFiles }).failures).toContainEqual({
        code: "protected_file_membership_mismatch",
        prefix: "dev/docs/test-design/",
      });
  });

  it("CANDIDATE-U-PLACEGUARD-050: validates mixed file and directory targets against dual-root candidates", async () => {
    const api = await extendedApi();
    const current = { implementation: ["src/"], protected: ["docs/test-design/"] };
    const moves = [
      {
        from: "docs/test-design/harness/L7-a.md",
        to: "dev/docs/test-design/harness/L7-unit/L7-a.md",
        kind: "file" as const,
      },
      {
        from: "docs/test-design/harness/legacy",
        to: "dev/docs/test-design/harness/L8-unit/legacy",
        kind: "dir" as const,
      },
    ];
    const derived = api.derivePostMovePaths({ current, moveTable: moveTable(moves) });
    expect(derived.protected).toEqual([
      "dev/docs/test-design/",
      "dev/docs/test-design/harness/L8-unit/legacy/",
    ]);
    expect(derived.protectedFileTargets).toEqual([moves[0]?.to]);
    expect(derived.protectedDirectoryTargets).toEqual([
      "dev/docs/test-design/harness/L8-unit/legacy/",
    ]);

    const wrongRoot = api.derivePostMovePaths({
      current,
      moveTable: moveTable([moves[0] as (typeof moves)[number], { ...moves[1], to: "misc/td" }]),
    });
    expect(wrongRoot.protectedDirectoryTargets).toEqual(["misc/td/"]);
    const wrongRootReadiness = api.checkPostMoveProtectionReady({
      derived: wrongRoot,
      structureDoc: structureDoc(current),
      oldPrefixes: ["docs/test-design/"],
      transitionalRows: oldRows.map((path) => ({ path })),
      dualRootPaths: {
        implementation: ["src/"],
        protected: ["docs/test-design/", "dev/docs/test-design/"],
      },
      trackedFiles: ["src/a.ts", moves[0]?.to ?? "", "misc/td/legacy/a.md", ...oldRows],
    });
    expect(wrongRootReadiness.failures).toContainEqual({
      code: "structure_table_mismatch",
      prefix: "docs/test-design/",
    });
  });

  it("CANDIDATE-U-PLACEGUARD-050: rejects an omitted new dual-root candidate", async () => {
    const api = await extendedApi();
    const current = { implementation: ["src/"], protected: ["docs/test-design/"] };
    const derived = api.derivePostMovePaths({ current, moveTable: moveTable(fileMoves) });
    const result = api.checkPostMoveProtectionReady({
      derived,
      structureDoc: structureDoc(current),
      oldPrefixes: ["docs/test-design/"],
      transitionalRows: oldRows.map((path) => ({ path })),
      dualRootPaths: { implementation: ["src/"], protected: ["docs/test-design/"] },
      trackedFiles: ["src/a.ts", ...targets, ...oldRows],
    });
    expect(result.failures).toContainEqual({
      code: "structure_table_mismatch",
      prefix: "dev/docs/test-design/",
    });
  });

  it("CANDIDATE-U-PLACEGUARD-043: rejects missing registered residual and unexpected old residual", async () => {
    const api = await extendedApi();
    const current = { implementation: ["src/"], protected: ["docs/test-design/"] };
    const derived = api.derivePostMovePaths({
      current,
      moveTable: moveTable(fileMoves),
    });
    const common = {
      derived,
      structureDoc: structureDoc(current),
      oldPrefixes: ["docs/test-design/"],
      transitionalRows: oldRows.map((path) => ({ path })),
      dualRootPaths: {
        implementation: ["src/"],
        protected: ["docs/test-design/", "dev/docs/test-design/"],
      },
    };
    expect(
      api.checkPostMoveProtectionReady({
        ...common,
        trackedFiles: ["src/a.ts", ...targets, residual0],
      }).failures,
    ).toContainEqual({ code: "old_prefix_transitional_mismatch", prefix: "docs/test-design/" });
    expect(
      api.checkPostMoveProtectionReady({
        ...common,
        trackedFiles: ["src/a.ts", ...targets, ...oldRows, "docs/test-design/retained.md"],
      }).failures,
    ).toContainEqual({ code: "old_prefix_populated", prefix: "docs/test-design/" });
  });
});

describe("post-move design protection (f): in-prefix and multi-target", () => {
  it("CANDIDATE-U-PLACEGUARD-038: renames inside a prefix keep the prefix", async () => {
    const api = await load();
    const r = api.derivePostMovePaths({
      current: { implementation: ["src/"], protected: ["docs/test-design/"] },
      moveTable: moveTable([
        {
          from: "docs/test-design/harness/L8-a.md",
          to: "docs/test-design/harness/L9-a.md",
          kind: "file",
        },
        { from: "docs/test-design/L8", to: "docs/test-design/L9", kind: "dir" },
      ]),
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(sorted(r.protected)).toEqual(["docs/test-design/"]);
  });

  it("CANDIDATE-U-PLACEGUARD-039: a prefix split across several targets maps to all of them", async () => {
    const api = await load();
    const moves = [
      { from: "src/k", to: "product/kernel", kind: "dir" as const },
      { from: "src/e", to: "product/engine", kind: "dir" as const },
      { from: "src/r", to: "dev/release", kind: "dir" as const },
    ];
    const expected = ["dev/release/", "product/engine/", "product/kernel/"];
    for (const order of [moves, [...moves].reverse()]) {
      const r = api.derivePostMovePaths({
        current: { implementation: ["src/"], protected: ["docs/design/"] },
        moveTable: moveTable(order),
      });
      expect(r.ok).toBe(true);
      if (r.ok) expect(sorted(r.implementation)).toEqual(expected);
    }
  });

  it("CANDIDATE-U-PLACEGUARD-040: canonical-root file splits retain exact targets", async () => {
    const api = await loadPlacement<{
      derivePostMovePaths(input: { current: ProtectionPaths; moveTable: MoveTable }): {
        ok: boolean;
        protected?: string[];
        protectedFileTargets?: string[];
      };
    }>("post-move-protection");
    const moves = [
      {
        from: "docs/test-design/harness/L7-a.md",
        to: "dev/docs/test-design/harness/L7-unit/L7-a.md",
        kind: "file" as const,
      },
      {
        from: "docs/test-design/harness/L8-b.md",
        to: "dev/docs/test-design/harness/L9-integration/L8-b.md", // v3.1 の番号を残した file 名
        kind: "file" as const,
      },
    ];
    for (const ordered of [moves, [...moves].reverse()]) {
      const r = api.derivePostMovePaths({
        current: { implementation: [], protected: ["docs/test-design/"] },
        moveTable: moveTable(ordered),
      });
      expect(r).toMatchObject({ ok: true, protected: ["dev/docs/test-design/"] });
      expect(r.protectedFileTargets).toEqual(ordered.map((move: { to: string }) => move.to).sort());
    }
  });

  it.each([
    "dev/docs/governance/L8-b.md",
    "dev/test-design/L8-b.md",
  ])("CANDIDATE-U-PLACEGUARD-041: rejects unrelated destination root %s", async (badTarget) => {
    const api = await load();
    const r = api.derivePostMovePaths({
      current: { implementation: [], protected: ["docs/test-design/"] },
      moveTable: moveTable([
        {
          from: "docs/test-design/harness/L7-a.md",
          to: "dev/docs/test-design/harness/L7-unit/L7-a.md",
          kind: "file",
        },
        { from: "docs/test-design/harness/L8-b.md", to: badTarget, kind: "file" },
      ]),
    });
    expect(r).toEqual({ ok: false, code: "prefix_split", prefix: "docs/test-design/" });
  });
});

describe("post-move design protection (f): readiness", () => {
  const ready = (
    api: Api,
    over: Partial<Parameters<Api["checkPostMoveProtectionReady"]>[0]> = {},
  ) =>
    api.checkPostMoveProtectionReady({
      derived: NEW_PATHS,
      structureDoc: structureDoc(NEW_PATHS),
      trackedFiles: POST_FILES,
      oldPrefixes: ["docs/design/", "docs/test-design/", "src/"],
      ...over,
    });

  it("CANDIDATE-U-PLACEGUARD-031: matching tables and populated new prefixes are ready (row order is free)", async () => {
    const api = await load();
    expect(ready(api).ok).toBe(true);
    expect(ready(api, { structureDoc: structureDoc(NEW_PATHS, "desc") }).ok).toBe(true);
  });

  it("CANDIDATE-U-PLACEGUARD-032: stale, unreadable, empty or extended tables fail", async () => {
    const api = await load();
    const stale = ready(api, { structureDoc: structureDoc(CURRENT) });
    expect(stale.failures.map((f) => f.code)).toContain("structure_table_mismatch");
    const doc = structureDoc(NEW_PATHS);
    const renamed = ready(api, { structureDoc: doc.replace("判定 path", "判定 PATH") });
    expect(renamed.ok).toBe(false);
    const emptied = ready(api, {
      structureDoc: structureDoc({ implementation: [], protected: NEW_PATHS.protected }),
    });
    expect(emptied.ok).toBe(false);
    const extra = ready(api, {
      structureDoc: structureDoc({
        ...NEW_PATHS,
        implementation: [...NEW_PATHS.implementation, "lib/"],
      }),
    });
    expect(extra.failures).toContainEqual({ code: "structure_table_mismatch", prefix: "lib/" });
  });

  it("CANDIDATE-U-PLACEGUARD-033: an emptied new prefix is prefix_empty", async () => {
    const api = await load();
    const r = ready(api, { trackedFiles: POST_FILES.filter((p) => !p.startsWith("spec/design/")) });
    expect(r.failures).toEqual([{ code: "prefix_empty", prefix: "spec/design/" }]);
  });

  it("CANDIDATE-U-PLACEGUARD-034: a populated old prefix is old_prefix_populated", async () => {
    const api = await load();
    const r = ready(api, { trackedFiles: [...POST_FILES, "docs/design/harness/z.md"] });
    expect(r.failures).toEqual([{ code: "old_prefix_populated", prefix: "docs/design/" }]);
  });
});
