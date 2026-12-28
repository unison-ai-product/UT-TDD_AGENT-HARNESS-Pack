import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createSystemCodemodPort } from "../src/github/design-protection-restructure-codemod.ts";
import { SystemGitCommandPort } from "../src/github/git-diff.ts";
import {
  checkRestructureGate,
  countingCodemod,
  evaluateMoveFixture,
  fixturePin,
  loadGate,
} from "./support/design-protection-restructure-fixture.ts";
import {
  fixturePinFrom,
  makeMoveFixture,
} from "./support/design-protection-restructure-move-fixture.ts";
import { makeAdvancedBaseScenario } from "./support/design-protection-restructure-scenarios.ts";
import { gitTextRaw as git } from "./support/git.ts";
import { removeTestTree } from "./support/temp-tree.ts";

function commitWithPathBlob(
  git: SystemGitCommandPort,
  parent: string,
  path: string,
  content: string,
): string {
  const indexRoot = mkdtempSync(join(tmpdir(), "ut-tdd-dprot-head-index-"));
  const env = { ...process.env, GIT_INDEX_FILE: join(indexRoot, "index") };
  try {
    git.run(["read-tree", parent], { env });
    const blob = Buffer.from(
      git.run(["hash-object", "-w", "--stdin"], { env, input: Buffer.from(content, "utf8") }),
    )
      .toString("ascii")
      .trim();
    git.run(["update-index", "--add", "--cacheinfo", "100644", blob, path], { env });
    const tree = Buffer.from(git.run(["write-tree"], { env }))
      .toString("ascii")
      .trim();
    return Buffer.from(
      git.run(["commit-tree", tree, "-p", parent, "-m", "independent head content mismatch"], {
        env,
      }),
    )
      .toString("ascii")
      .trim();
  } finally {
    rmSync(indexRoot, { recursive: true, force: true });
  }
}

describe("issue #2344 U-DPROT-033 U-DPROT-046 restructure move Red oracles", () => {
  it("U-DPROT-033(a): pin=null は通常の拒否を保って移動評価へ進まない", async () => {
    const calls = { count: 0 };
    const result = await checkRestructureGate(
      [
        { kind: "modified", path: "src/a.ts" },
        { kind: "modified", path: "docs/design/harness/x.md" },
        {
          kind: "renamed",
          from: "docs/test-design/harness/y.md",
          path: "test-design/harness/y.md",
        },
      ],
      null,
      countingCodemod(calls),
    );

    expect(calls.count).toBe(0);
    expect(result).toMatchObject({
      ok: false,
      classification: "implementation",
      violations: expect.arrayContaining([
        expect.objectContaining({ code: "protected-modified", path: "docs/design/harness/x.md" }),
        expect.objectContaining({
          code: "protected-renamed",
          from: "docs/test-design/harness/y.md",
          path: "test-design/harness/y.md",
        }),
      ]),
      restructure: { evaluated: false, reasons: [] },
    });
  });

  it("U-DPROT-033(b): 非実装 PR は pin があっても移動評価へ進まない", async () => {
    const calls = { count: 0 };
    const result = await checkRestructureGate(
      [{ kind: "modified", path: "docs/design/harness/readme.md" }],
      fixturePin(),
      countingCodemod(calls),
    );

    expect(calls.count).toBe(0);
    expect(result).toMatchObject({
      ok: true,
      classification: "non-implementation",
      restructure: { evaluated: false, reasons: [] },
    });
  });

  it("U-DPROT-033(c): 違反の無い実装 PR は移動評価へ進まない", async () => {
    const calls = { count: 0 };
    const result = await checkRestructureGate(
      [{ kind: "modified", path: "src/a.ts" }],
      fixturePin(),
      countingCodemod(calls),
    );

    expect(calls.count).toBe(0);
    expect(result).toMatchObject({
      ok: true,
      classification: "implementation",
      violations: [],
      restructure: { evaluated: false, reasons: [] },
    });
  });

  it("U-DPROT-046(a): hook と保護文書だけの変更は非実装 PR のまま", async () => {
    const calls = { count: 0 };
    const result = await checkRestructureGate(
      [
        { kind: "modified", path: ".claude/hooks/work-guard.ts" },
        { kind: "modified", path: "docs/design/harness/x.md" },
      ],
      fixturePin(),
      countingCodemod(calls),
    );

    expect(calls.count).toBe(0);
    expect(result).toMatchObject({
      ok: true,
      classification: "non-implementation",
      restructure: { evaluated: false, reasons: [] },
    });
  });

  it("U-DPROT-046(b): workflow と保護文書だけの変更は非実装 PR のまま", async () => {
    const calls = { count: 0 };
    const result = await checkRestructureGate(
      [
        { kind: "modified", path: ".github/workflows/harness-check.yml" },
        { kind: "modified", path: "docs/test-design/harness/y.md" },
      ],
      fixturePin(),
      countingCodemod(calls),
    );

    expect(calls.count).toBe(0);
    expect(result).toMatchObject({
      ok: true,
      classification: "non-implementation",
      restructure: { evaluated: false, reasons: [] },
    });
  });
});

const BOOKKEEPING_PATHS = [
  "docs/design/harness/L4-basic-design/repository-placement.md",
  "docs/design/harness/L6-function-design/design-protection-restructure-move.md",
  "src/github/design-protection.ts",
];

function treeEntries(
  fixture: ReturnType<typeof makeMoveFixture>,
  commit: string,
): Map<string, { mode: string; oid: string }> {
  return new Map(
    git(fixture.root, "ls-tree", "-r", "-z", "--full-tree", commit)
      .split("\0")
      .filter((record) => record !== "")
      .map((record) => {
        const [metadata, path] = record.split("\t");
        const [mode, , oid] = metadata?.split(" ") ?? [];
        if (!mode || !oid || !path) throw new Error(`invalid ls-tree record: ${record}`);
        return [path, { mode, oid }];
      }),
  );
}

function legacyTreeWithoutOverlay(fixture: ReturnType<typeof makeMoveFixture>): string {
  const reportPath = `${fixture.root}/without-overlay-report.json`;
  const result = spawnSync(
    process.execPath,
    [
      resolve("dev/scripts/codemod-restructure.mjs"),
      "--base-commit",
      fixture.original,
      "--move-table",
      fixture.moveTablePath,
      "--move-table-sha256",
      fixture.moveTableSha256,
      "--codemod-commit",
      fixture.base,
      "--report-file",
      reportPath,
    ],
    { cwd: fixture.root, encoding: "utf8", windowsHide: true },
  );
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
  return JSON.parse(readFileSync(reportPath, "utf8")).tree_oid as string;
}

function assertOverlayFixture(fixture: ReturnType<typeof makeMoveFixture>): void {
  const t0 = treeEntries(fixture, fixture.original);
  const base = treeEntries(fixture, fixture.base);
  const effective = treeEntries(fixture, fixture.effectiveCommit);
  const overlayPaths = [...BOOKKEEPING_PATHS].sort((left, right) => left.localeCompare(right));
  const allPaths = new Set([...t0.keys(), ...effective.keys()]);
  const changedPaths = [...allPaths]
    .filter((path) => {
      const before = t0.get(path);
      const after = effective.get(path);
      return before?.mode !== after?.mode || before?.oid !== after?.oid;
    })
    .sort((left, right) => left.localeCompare(right));

  expect(
    new Set([
      git(fixture.root, "rev-parse", `${fixture.original}^{tree}`).trim(),
      git(fixture.root, "rev-parse", `${fixture.base}^{tree}`).trim(),
      git(fixture.root, "rev-parse", `${fixture.effectiveCommit}^{tree}`).trim(),
    ]).size,
  ).toBe(3);
  expect(git(fixture.root, "rev-parse", `${fixture.effectiveCommit}^`).trim()).toBe(
    fixture.original,
  );
  expect(changedPaths).toEqual(overlayPaths);
  for (const path of BOOKKEEPING_PATHS) {
    const t0Entry = t0.get(path);
    const baseEntry = base.get(path);
    const effectiveEntry = effective.get(path);
    expect(t0Entry, `${path} exists at T0`).toBeDefined();
    expect(baseEntry, `${path} exists at B`).toBeDefined();
    expect(baseEntry, `${path} is advanced from T0 in B`).not.toEqual(t0Entry);
    expect(effectiveEntry, `${path} at T0′ is copied from B`).toEqual(baseEntry);
  }
  for (const path of allPaths) {
    if (BOOKKEEPING_PATHS.includes(path)) continue;
    expect(effective.get(path), `${path} outside overlay is unchanged from T0`).toEqual(
      t0.get(path),
    );
  }
  const overlayPath = BOOKKEEPING_PATHS[0];
  const movedPath = "docs/design/harness/x.md";
  const targetPath = "design/harness/x.md";
  expect(git(fixture.root, "show", `${fixture.original}:${overlayPath}`)).not.toContain(movedPath);
  expect(git(fixture.root, "show", `${fixture.base}:${overlayPath}`)).toContain(movedPath);
  expect(git(fixture.root, "show", `${fixture.effectiveCommit}:${overlayPath}`)).toContain(
    movedPath,
  );
  const expectedOverlay = git(fixture.root, "show", `${fixture.expectedTree}:${overlayPath}`);
  expect(expectedOverlay).toContain(targetPath);
  expect(expectedOverlay).not.toContain(movedPath);
  const noOverlayTree = legacyTreeWithoutOverlay(fixture);
  expect(noOverlayTree).not.toBe(fixture.expectedTree);
  expect(git(fixture.root, "show", `${noOverlayTree}:${overlayPath}`)).not.toContain(movedPath);
}

describe("issue #2344 bookkeeping overlay Red oracles", () => {
  it("CANDIDATE-U-DPROT-054 fixture control: B, T0, and T0′ contain exactly the three-path overlay", () => {
    const fixture = makeMoveFixture({ protectedMove: true, overlayMovedPathReference: true });
    try {
      assertOverlayFixture(fixture);
    } finally {
      removeTestTree(fixture.root);
    }
  }, 120_000);

  it("CANDIDATE-U-DPROT-054: system port overlays all three B blobs onto trusted T0", async () => {
    const fixture = makeMoveFixture({
      protectedMove: true,
      overlayMovedPathReference: true,
      includeProductionCodemod: true,
    });
    const requests: unknown[] = [];
    try {
      assertOverlayFixture(fixture);
      expect(git(fixture.root, "show", `${fixture.base}:package-lock.json`)).toBe(
        readFileSync(join(process.cwd(), "package-lock.json"), "utf8"),
      );
      expect(existsSync(join(fixture.root, "node_modules"))).toBe(false);
      const objectsBefore = git(
        fixture.root,
        "cat-file",
        "--batch-all-objects",
        "--batch-check=%(objectname)",
      )
        .trim()
        .split("\n")
        .sort();
      const refsBefore = git(fixture.root, "for-each-ref", "--format=%(refname) %(objectname)");
      const statusBefore = git(fixture.root, "status", "--porcelain", "--untracked-files=all");

      const gitPort = new SystemGitCommandPort(fixture.root);
      const systemPort = createSystemCodemodPort(gitPort);
      let portResult: ReturnType<typeof systemPort.buildExpectedTree> | undefined;
      const gate = await loadGate();
      const result = await gate.checkDesignProtection({
        baseRef: fixture.base,
        headRef: fixture.head,
        git: gitPort,
        pin: {
          moveTablePath: fixture.moveTablePath,
          moveTableSha256: fixture.moveTableSha256,
          handEditsPath: fixture.handEditsPath,
          handEditsSha256: fixture.handEditsSha256,
          codemodEntryPath: fixture.codemodEntryPath,
          resolutionsSha256: fixture.resolutionsSha256,
        },
        codemod: {
          buildExpectedTree: (request) => {
            requests.push(request);
            portResult = systemPort.buildExpectedTree(request);
            return portResult;
          },
        },
      });

      expect(result).toMatchObject({
        ok: true,
        classification: "restructure-move",
        violations: [],
        restructure: { expectedTree: fixture.expectedTree, reasons: [] },
      });
      expect(requests).toHaveLength(1);
      const request = requests[0] as { effectiveTree?: { path: string }[] };
      expect(request.effectiveTree?.map((entry) => entry.path)).toEqual(BOOKKEEPING_PATHS);
      expect(requests[0]).toMatchObject({
        codemodCommit: fixture.base,
      });
      expect(portResult).toMatchObject({ ok: true, effectiveTreeOid: expect.any(String) });
      if (!portResult?.ok) throw new Error("system codemod port did not return a tree");
      const report = portResult.report as {
        base_commit: string;
        effective_tree: string;
        tree_oid: string;
      };
      if (!portResult.effectiveTreeEntries)
        throw new Error("system port omitted effective tree entries");
      expect(report).toMatchObject({
        base_commit: fixture.original,
        effective_tree: portResult.effectiveTreeOid,
        tree_oid: fixture.expectedTree,
      });
      expect(portResult.comparisonCommitVerified).toBe(true);
      for (const path of BOOKKEEPING_PATHS) {
        expect(portResult.effectiveTreeEntries.get(path)?.oid).toBe(
          git(fixture.root, "rev-parse", `${fixture.base}:${path}`).trim(),
        );
      }
      const objectsAfter = git(
        fixture.root,
        "cat-file",
        "--batch-all-objects",
        "--batch-check=%(objectname)",
      )
        .trim()
        .split("\n")
        .sort();
      expect(objectsAfter).toEqual(objectsBefore);
      expect(git(fixture.root, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(
        refsBefore,
      );
      expect(git(fixture.root, "status", "--porcelain", "--untracked-files=all")).toBe(
        statusBefore,
      );
    } finally {
      removeTestTree(fixture.root);
    }
  }, 120_000);

  it("CANDIDATE-U-RCODEMOD-091: dependency preflight stops before the production entry runs", async () => {
    const markerRoot = mkdtempSync(join(tmpdir(), "ut-tdd-pinned-gate-marker-"));
    const markerPath = join(markerRoot, "child-launched");
    const fixture = makeMoveFixture({
      protectedMove: true,
      includeProductionCodemod: true,
      modifyPackageLock: true,
      productionEntrySource: `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(markerPath)}, "launched");\nexport function runCodemodWithEffectiveTree() { throw new Error("child should not run"); }\n`,
    });
    try {
      const gate = await loadGate();
      const gitPort = new SystemGitCommandPort(fixture.root);
      const systemPort = createSystemCodemodPort(gitPort);
      let portResult: ReturnType<typeof systemPort.buildExpectedTree> | undefined;
      const result = await gate.checkDesignProtection({
        baseRef: fixture.base,
        headRef: fixture.head,
        git: gitPort,
        pin: fixturePinFrom(fixture),
        codemod: {
          buildExpectedTree: (request) => {
            portResult = systemPort.buildExpectedTree(request);
            return portResult;
          },
        },
      });
      expect(result.ok).toBe(false);
      expect(portResult).toMatchObject({
        ok: false,
        exitCode: 2,
        stopReasons: [
          expect.stringContaining("codemod dependency resolution stopped before execution:"),
        ],
      });
      expect(JSON.stringify(result)).toContain(
        "codemod dependency resolution stopped before execution:",
      );
      expect(existsSync(markerPath)).toBe(false);
    } finally {
      removeTestTree(fixture.root);
      rmSync(markerRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it.each([
    ["protected", "docs/design/harness/x.md"],
    ["codemod", "src/a.ts"],
  ] as const)(
    "CANDIDATE-U-DPROT-055: non-bookkeeping advance %s remains frozen",
    async (kind, path) => {
      const scenario = makeAdvancedBaseScenario(kind);
      const { fixture, base, head } = scenario;
      const requests: unknown[] = [];
      try {
        const result = await evaluateMoveFixture(fixture, head, requests, { baseRef: base });
        expect(result.ok).toBe(false);
        const reasons = result.restructure?.reasons ?? [];
        expect(reasons.filter((reason) => reason.code === "restructure-base-advanced")).toEqual([
          { code: "restructure-base-advanced", path },
        ]);
        expect(reasons).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              code: "restructure-hand-edit-unused",
              path: "dev/tests/t.test.ts",
            }),
          ]),
        );
        expect(result.restructure?.reasons).not.toEqual(
          expect.arrayContaining(
            BOOKKEEPING_PATHS.map((bookkeepingPath) =>
              expect.objectContaining({ path: bookkeepingPath }),
            ),
          ),
        );
      } finally {
        removeTestTree(fixture.root);
      }
    },
    120_000,
  );

  it("CANDIDATE-U-DPROT-055: base advance and distinct content mismatch are both reported", async () => {
    const scenario = makeAdvancedBaseScenario("protected");
    const { fixture, base, head } = scenario;
    try {
      const changedHead = commitWithPathBlob(
        new SystemGitCommandPort(fixture.root),
        head,
        "src/b.ts",
        "unexpected head-only content\n",
      );
      const requests: unknown[] = [];
      const result = await evaluateMoveFixture(fixture, changedHead, requests, { baseRef: base });
      const reasons = result.restructure?.reasons ?? [];
      expect(result.ok).toBe(false);
      expect(reasons.filter((reason) => reason.code === "restructure-base-advanced")).toEqual([
        { code: "restructure-base-advanced", path: "docs/design/harness/x.md" },
      ]);
      expect(reasons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "restructure-outside-mismatch", path: "src/b.ts" }),
        ]),
      );
      expect(reasons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "restructure-hand-edit-unused",
            path: "dev/tests/t.test.ts",
          }),
        ]),
      );
      expect(requests).toHaveLength(1);
    } finally {
      removeTestTree(fixture.root);
    }
  }, 120_000);
});
