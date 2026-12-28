import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildTrackedTargetRegistry } from "../src/disposition/adapters/tracked-target-registry.ts";
import { resolveCanonicalTarget } from "../src/disposition/domain/target-resolver.ts";
import { evaluateStaticGate } from "../src/gate/static.ts";
import { loadGateConfirmDocs } from "../src/lint/gate-confirm.ts";
import { loadL6CompletionInputs } from "../src/lint/l6-completion.ts";
import { loadL7CompletionDocs } from "../src/lint/l7-completion.ts";
import { loadScreenImplPairFreezeInput } from "../src/lint/screen-impl-pair-freeze.ts";
import {
  canonicalizeVModelPath,
  isHarnessDesignRoot,
  placedAuthoringSourcePath,
  resolveAuthoringSourceAbsolutePath,
  resolveAuthoringSourcePath,
  resolveDesignRoot,
  resolveVModelRoots,
} from "../src/shared/design-root.ts";
import { logicalName } from "../src/shared/logical-scan.ts";
import { analyzeDesignDocCrossIntegrity } from "../src/state-db/spec-ir-projections.ts";
import { lintVmodel, loadPairDocs } from "../src/vmodel/lint.ts";
import { gitTextRaw as git } from "./support/git.ts";
import { removeTestTree } from "./support/temp-tree.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

function fixtureRoot(): string {
  return mkdtempSync(join(tmpdir(), "ut-tdd-design-root-"));
}

describe("release consumer design root (PLAN-L7-676 PR-2b)", () => {
  it("U-RCDEV-011: resolves consumer roots, preserves harness priority, and maps catalog paths", () => {
    const root = fixtureRoot();
    try {
      mkdirSync(join(root, "docs", "design"), { recursive: true });
      mkdirSync(join(root, "docs", "test-design"), { recursive: true });
      expect(resolveVModelRoots(root)).toEqual({
        designRoot: "docs/design",
        testDesignRoot: "docs/test-design",
      });
      expect(resolveAuthoringSourcePath(root, "docs/design/harness/L6/x.md")).toBe(
        "docs/design/L6/x.md",
      );
      expect(resolveAuthoringSourcePath(root, "docs/test-design/harness/L7/x.md")).toBe(
        "docs/test-design/L7/x.md",
      );

      mkdirSync(join(root, "docs", "design", "harness"), { recursive: true });
      mkdirSync(join(root, "docs", "test-design", "harness"), { recursive: true });
      expect(resolveVModelRoots(root)).toEqual({
        designRoot: "docs/design/harness",
        testDesignRoot: "docs/test-design/harness",
      });
      expect(resolveAuthoringSourcePath(root, "docs/design/harness/L6/x.md")).toBe(
        "docs/design/harness/L6/x.md",
      );
    } finally {
      removeTestTree(root);
    }
  });

  it("U-RCDEV-012: missing document roots return typed results without ENOENT", () => {
    const root = fixtureRoot();
    try {
      const gates = ["G1", "G2", "G3", "G4", "G5", "G6", "G7"];
      for (const gate of gates) {
        const result = evaluateStaticGate({ gate, repoRoot: root });
        expect(result).toMatchObject({ gate, applicable: true, passed: false });
        expect(result.messages.join("\n")).not.toContain("ENOENT");
      }
      expect(loadPairDocs(root)).toEqual([]);
      expect(lintVmodel(undefined, root).messages.join("\n")).not.toContain("ENOENT");
      expect(loadGateConfirmDocs(root)).toEqual({
        gateText: readFileSync(
          join(headSnapshotRoot(), "dev/docs/governance/gate-design.md"),
          "utf8",
        ),
        docs: [],
      });
      expect(loadL6CompletionInputs(root).l6Docs).toEqual([]);
      expect(loadL7CompletionDocs(root)).toEqual([]);
      expect(loadScreenImplPairFreezeInput(root).screenDesignPresent).toBe(false);
    } finally {
      removeTestTree(root);
    }
  });
});

type Layout =
  | "old-harness"
  | "new-harness"
  | "new-and-old-harness"
  | "consumer"
  | "new-harness-and-consumer";

const LAYOUT_DIRS: Record<Layout, string[]> = {
  "old-harness": ["docs/design/harness", "docs/test-design/harness"],
  "new-harness": ["dev/docs/design/harness", "dev/docs/test-design/harness"],
  "new-and-old-harness": [
    "docs/design/harness",
    "docs/test-design/harness",
    "dev/docs/design/harness",
    "dev/docs/test-design/harness",
  ],
  consumer: ["docs/design", "docs/test-design"],
  "new-harness-and-consumer": [
    "dev/docs/design/harness",
    "dev/docs/test-design/harness",
    "docs/design",
    "docs/test-design",
  ],
};

function withLayout<T>(layout: Layout, run: (root: string) => T): T {
  const root = fixtureRoot();
  try {
    for (const dir of LAYOUT_DIRS[layout]) mkdirSync(join(root, dir), { recursive: true });
    return run(root);
  } finally {
    removeTestTree(root);
  }
}

function countMarkdown(dir: string): number {
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) count += countMarkdown(join(dir, entry.name));
    else if (entry.name.endsWith(".md")) count += 1;
  }
  return count;
}

const NEW_ROOTS = {
  designRoot: "dev/docs/design/harness",
  testDesignRoot: "dev/docs/test-design/harness",
};
const OLD_ROOTS = { designRoot: "docs/design/harness", testDesignRoot: "docs/test-design/harness" };
const CONSUMER_ROOTS = { designRoot: "docs/design", testDesignRoot: "docs/test-design" };

describe("V-model root dual candidate (issue #2237)", () => {
  it("CANDIDATE-U-VROOT-001: new harness root wins over the old one and the consumer root", () => {
    expect(withLayout("old-harness", resolveVModelRoots)).toEqual(OLD_ROOTS);
    expect(withLayout("new-and-old-harness", resolveVModelRoots)).toEqual(NEW_ROOTS);
    expect(withLayout("consumer", resolveVModelRoots)).toEqual(CONSUMER_ROOTS);
    expect(withLayout("new-harness-and-consumer", resolveVModelRoots)).toEqual(NEW_ROOTS);
  });

  it("CANDIDATE-U-VROOT-002: harness branch is decided by the root set, not by prefix", () => {
    expect(isHarnessDesignRoot("dev/docs/design/harness")).toBe(true);
    expect(isHarnessDesignRoot("docs/design/harness")).toBe(true);
    expect(isHarnessDesignRoot("docs/design")).toBe(false);
    expect(isHarnessDesignRoot("dev/docs/design")).toBe(false);
    expect(isHarnessDesignRoot("docs/design/harness/L1-requirements")).toBe(false);
    // O = 移動前の harness、N = 移動後の harness、C = consumer。N は O と一致し、C と一致しない。
    const gateResult = (layout: Layout, gate: string) =>
      withLayout(layout, (root) => {
        const result = evaluateStaticGate({ gate, repoRoot: root });
        const rootPath = root.replaceAll("\\", "/");
        const messages = result.messages.map((message) =>
          message
            .replaceAll("\\", "/")
            .replaceAll(rootPath, "<root>")
            .replaceAll("dev/docs/", "docs/"),
        );
        return { passed: result.passed, messages };
      });
    for (const gate of ["G1", "G3", "G9", "G10"]) {
      const harness = gateResult("new-harness", gate);
      expect(harness, gate).toEqual(gateResult("old-harness", gate));
      expect(harness, gate).not.toEqual(gateResult("consumer", gate));
    }
  });

  it("CANDIDATE-U-VROOT-003: canonicalizeVModelPath accepts an optional leading dev/", () => {
    const cases: Array<[string, string]> = [
      ["dev/docs/design/harness/L1-x/y.md", "docs/design/L1-x/y.md"],
      ["dev/docs/test-design/harness/L7-unit/z.md", "docs/test-design/L7-unit/z.md"],
      ["docs/design/harness/L1-x/y.md", "docs/design/L1-x/y.md"],
      ["docs/design/L1-x/y.md", "docs/design/L1-x/y.md"],
      ["dev/docs/governance/a.md", "dev/docs/governance/a.md"],
      ["dev\\docs\\design\\harness\\L1-x\\y.md", "docs/design/L1-x/y.md"],
    ];
    for (const [input, expected] of cases) expect(canonicalizeVModelPath(input)).toBe(expected);
  });

  it("CANDIDATE-U-VROOT-004: the resolved real-repo roots exist and hold at least 150 markdown files", () => {
    const repoRoot = headSnapshotRoot();
    const roots = resolveVModelRoots(repoRoot);
    for (const root of [roots.designRoot, roots.testDesignRoot]) {
      expect(statSync(join(repoRoot, root)).isDirectory()).toBe(true);
      expect(countMarkdown(join(repoRoot, root))).toBeGreaterThanOrEqual(150);
    }
  });

  it("CANDIDATE-U-VROOT-005: old harness and consumer layouts keep their current results", () => {
    const resolveAll = (root: string) => [
      resolveDesignRoot(root),
      resolveAuthoringSourcePath(root, "docs/design/harness/L6/x.md"),
      resolveAuthoringSourcePath(root, "docs/test-design/harness/L7/x.md"),
    ];
    expect(withLayout("old-harness", resolveAll)).toEqual([
      "docs/design/harness",
      "docs/design/harness/L6/x.md",
      "docs/test-design/harness/L7/x.md",
    ]);
    expect(withLayout("consumer", resolveAll)).toEqual([
      "docs/design",
      "docs/design/L6/x.md",
      "docs/test-design/L7/x.md",
    ]);
  });

  it("CANDIDATE-U-VROOT-006: catalog paths are placed through the existing target placement rows", () => {
    const cases: Array<[string, string | null]> = [
      [
        "docs/design/harness/L0-planning/charter.md",
        "dev/docs/design/harness/L0-planning/charter.md",
      ],
      [
        "docs/test-design/harness/L8-integration-test-design.md", // v3.1 の配置の path
        "dev/docs/test-design/harness/L9-integration/L9-integration-test-design.md",
      ],
      [
        "docs/test-design/harness/L10-ux-validation-test-design.md", // v3.1 の配置の path
        "dev/docs/test-design/harness/L11-ux/L11-ux-validation-test-design.md",
      ],
      [
        "docs/test-design/harness/L14-operational-test-design.md",
        "dev/docs/test-design/harness/L14-operational/L14-operational-test-design.md",
      ],
      [
        "docs/governance/document-system-map.md#1b",
        "dev/docs/governance/document-system-map.md#1b",
      ],
      ["docs/adr/ADR-001-ut-tdd-harness-redesign-and-language.md", null],
      [
        "docs/process/evidence/g11-uat-review-design.md",
        "dev/docs/process/evidence/g11-uat-review-design.md",
      ],
      [
        "docs/process/evidence/g13-post-deploy-verification-design.md",
        "dev/docs/process/evidence/g13-post-deploy-verification-design.md",
      ],
      ["dev/docs/process/evidence/g11-uat-review-design.md", null],
      ["dev/docs/process/evidence/g13-post-deploy-verification-design.md", null],
      ["dev/docs/design/harness/L0-planning/charter.md", null],
    ];
    for (const [input, expected] of cases) expect(placedAuthoringSourcePath(input)).toBe(expected);
  });

  it("CANDIDATE-U-VROOT-007: catalog resolution uses the placement only under the new harness root", () => {
    const l8 = "docs/test-design/harness/L8-integration-test-design.md"; // v3.1 の配置の path
    const l6 = "docs/design/harness/L6/x.md";
    const g11 = "docs/process/evidence/g11-uat-review-design.md";
    const g13 = "docs/process/evidence/g13-post-deploy-verification-design.md";
    const adr = "docs/adr/ADR-001-ut-tdd-harness-redesign-and-language.md";
    const resolveBoth = (root: string) => [
      resolveAuthoringSourcePath(root, l8),
      resolveAuthoringSourcePath(root, l6),
      resolveAuthoringSourcePath(root, g11),
      resolveAuthoringSourcePath(root, g13),
      resolveAuthoringSourcePath(root, adr),
    ];
    expect(withLayout("new-and-old-harness", resolveBoth)).toEqual([
      "dev/docs/test-design/harness/L9-integration/L9-integration-test-design.md",
      "dev/docs/design/harness/L6/x.md",
      "dev/docs/process/evidence/g11-uat-review-design.md",
      "dev/docs/process/evidence/g13-post-deploy-verification-design.md",
      adr,
    ]);
    expect(withLayout("old-harness", resolveBoth)).toEqual([l8, l6, g11, g13, adr]);
    expect(withLayout("consumer", resolveBoth)).toEqual([
      "docs/test-design/L8-integration-test-design.md", // v3.1 の番号の導入先の path
      "docs/design/L6/x.md",
      g11,
      g13,
      adr,
    ]);
  });

  it("CANDIDATE-U-VROOT-008: exact-match consumers accept both the catalog path and its placement", () => {
    const def = (spec_id: string, source_path: string) =>
      ({ spec_id, source_path, owner_path: source_path }) as never;
    // 旧 path は、移動後の名前から論理名へ戻して作る。
    const oldCharter = logicalName("dev/docs/design/harness/L0-planning/charter.md");
    const oldPath = logicalName(
      "dev/docs/test-design/harness/L9-integration/L9-integration-test-design.md",
    );
    const result = analyzeDesignDocCrossIntegrity({
      defs: [
        def("FR-1", "dev/docs/test-design/harness/L9-integration/L9-integration-test-design.md"),
        def("FR-2", "dev/docs/design/harness/L6-function-design/other.md"),
      ],
      relations: [],
      catalog_entries: [
        {
          authoring_source_path: oldPath,
        } as never,
      ],
    });
    expect(result.checked_docs).toBe(1);

    // 旧 path 照合: catalog の旧 path の def も対象に数える (写した path だけに絞る実装を殺す)。
    const withOldPath = analyzeDesignDocCrossIntegrity({
      defs: [
        def("FR-1", "dev/docs/test-design/harness/L9-integration/L9-integration-test-design.md"),
        def("FR-3", oldPath),
        def("FR-2", "dev/docs/design/harness/L6-function-design/other.md"),
      ],
      relations: [],
      catalog_entries: [
        {
          authoring_source_path: oldPath,
        } as never,
      ],
    });
    expect(withOldPath.checked_docs).toBe(2);

    // 移動前の不変: 写した path の def が無ければ、旧 path の def だけが対象で結果は変わらない。
    const preMove = analyzeDesignDocCrossIntegrity({
      defs: [def("FR-3", oldPath), def("FR-2", "docs/design/harness/L6-function-design/other.md")],
      relations: [],
      catalog_entries: [
        {
          authoring_source_path: oldPath,
        } as never,
      ],
    });
    expect(preMove.checked_docs).toBe(1);

    const root = fixtureRoot();
    try {
      const header =
        "| doc_type_id | layer | sub_doc | category | requirement_class | applicability | default_status | source_doc_family | authoring_source_path | projection_table | profile_controlled | skip_reason_required |";
      const divider = `|${"---|".repeat(12)}`;
      const row = `| \`DOC-L0-CHARTER\` | \`L0\` | \`charter\` | \`planning\` | \`core\` | \`in_scope\` | \`required\` | \`vmodel-core\` | \`${oldCharter}\` | \`spec_defs\` | \`false\` | \`false\` |`;
      mkdirSync(join(root, "docs/governance"), { recursive: true });
      mkdirSync(join(root, "dev/docs/design/harness/L0-planning"), { recursive: true });
      // 移動先への別名は本体だけに作る (logical-path-roots.md §4)。移動後の本体の印を置く。
      writeFileSync(join(root, "package.json"), '{"utTdd":{"artifactProfile":"source"}}\n');
      writeFileSync(
        join(root, "docs/governance/vmodel-document-catalog.md"),
        `# catalog\n\n${header}\n${divider}\n${row}\n`,
      );
      writeFileSync(join(root, "dev/docs/design/harness/L0-planning/charter.md"), "# charter\n");
      git(root, "init", "--quiet");
      git(root, "add", "-A");
      const registry = buildTrackedTargetRegistry(root, []);
      expect(resolveCanonicalTarget({ kind: "artifact_path", ref: oldCharter }, registry)).toEqual({
        ok: true,
        value: {
          kind: "artifact_path",
          canonicalRefs: ["dev/docs/design/harness/L0-planning/charter.md"],
        },
      });
    } finally {
      removeTestTree(root);
    }

    // 移動前の不変: 旧 path だけが追跡されているなら、旧 path のまま解決する。
    const preMoveRoot = fixtureRoot();
    try {
      const header =
        "| doc_type_id | layer | sub_doc | category | requirement_class | applicability | default_status | source_doc_family | authoring_source_path | projection_table | profile_controlled | skip_reason_required |";
      const divider = `|${"---|".repeat(12)}`;
      const row = `| \`DOC-L0-CHARTER\` | \`L0\` | \`charter\` | \`planning\` | \`core\` | \`in_scope\` | \`required\` | \`vmodel-core\` | \`${oldCharter}\` | \`spec_defs\` | \`false\` | \`false\` |`;
      mkdirSync(join(preMoveRoot, "docs/governance"), { recursive: true });
      mkdirSync(join(preMoveRoot, "docs/design/harness/L0-planning"), { recursive: true });
      writeFileSync(
        join(preMoveRoot, "docs/governance/vmodel-document-catalog.md"),
        `# catalog\n\n${header}\n${divider}\n${row}\n`,
      );
      writeFileSync(join(preMoveRoot, "docs/design/harness/L0-planning/charter.md"), "# charter\n");
      git(preMoveRoot, "init", "--quiet");
      git(preMoveRoot, "add", "-A");
      const registry = buildTrackedTargetRegistry(preMoveRoot, []);
      // registry を直接確かめる (resolveCanonicalTarget は追跡済みの旧 path を優先するため、別名の有無を隠す)。
      expect(registry.trackedPaths.has("docs/design/harness/L0-planning/charter.md")).toBe(true);
      expect(registry.pathAliases["docs/design/harness/L0-planning/charter.md"]).toBeUndefined();
      expect(Object.values(registry.pathAliases).flat()).not.toContain(
        "dev/docs/design/harness/L0-planning/charter.md",
      );
      expect(resolveCanonicalTarget({ kind: "artifact_path", ref: oldCharter }, registry)).toEqual({
        ok: true,
        value: {
          kind: "artifact_path",
          canonicalRefs: ["docs/design/harness/L0-planning/charter.md"],
        },
      });
    } finally {
      removeTestTree(preMoveRoot);
    }
  });

  it("CANDIDATE-U-VROOT-009: every real-repo catalog row resolves to an existing file", () => {
    const repoRoot = headSnapshotRoot();
    const catalog = readFileSync(
      resolveAuthoringSourceAbsolutePath(repoRoot, "docs/governance/vmodel-document-catalog.md"),
      "utf8",
    );
    const paths = catalog
      .split(/\r?\n/)
      .filter((line) => line.startsWith("| `DOC-"))
      .map((line) => (line.split("|")[9] ?? "").trim().replaceAll("`", ""));
    expect(paths.length).toBeGreaterThan(0);
    const missing = paths.filter((path) => {
      const absolute = resolveAuthoringSourceAbsolutePath(repoRoot, path).split("#")[0] ?? "";
      return !existsSync(absolute) || !statSync(absolute).isFile();
    });
    expect(missing).toEqual([]);
  });
});
