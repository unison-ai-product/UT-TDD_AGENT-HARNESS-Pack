/**
 * #2876 束 A1: V-model の層 root を読む loader が、#2237 の移動後の配置 (dev/docs/...) でも
 * 旧配置と同じ件数を読むことを確かめる回帰テスト。移動後の path は移動表 (placedDocId) で作り、
 * 旧 root の dir は移動後も残る (existsSync が真のまま) 形にする。
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkAcceptanceHumanStep } from "../src/lint/acceptance-human-step.ts";
import { loadDbProjectionRequirements } from "../src/lint/db-projection-coverage.ts";
import { loadDddTddInputs } from "../src/lint/ddd-tdd-rules.ts";
import { loadPlaceholderDepsDocs } from "../src/lint/placeholder-deps.ts";
import { loadSubDocSchemaIntegrityInput } from "../src/lint/sub-doc-schema-integrity.ts";
import { placedDocId } from "../src/shared/dual-root-docs.ts";
import { openHarnessDb } from "../src/state-db/index.ts";
import { rebuildHarnessDb } from "../src/state-db/projection-writer.ts";
import { loadSpecIrSources } from "../src/state-db/spec-ir-projections.ts";
import { removeTestTree } from "./support/temp-tree.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

type Layout = "old" | "moved";

const snapshotRoot = headSnapshotRoot();
const tempRoots: string[] = [];

afterAll(() => {
  for (const root of tempRoots) removeTestTree(root);
});

const OLD_ROOTS = ["docs/design/harness", "docs/test-design/harness", "docs/governance"];

/** 旧配置の path で与えた文書を、layout に従って置いた一時 tree を作る。 */
function buildTree(layout: Layout, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), `ut-tdd-vmroot-${layout}-`));
  tempRoots.push(root);
  // 旧 root の dir は移動後も残る。
  for (const dir of OLD_ROOTS) mkdirSync(join(root, dir), { recursive: true });
  for (const [oldPath, text] of Object.entries(files)) {
    const path = layout === "old" ? oldPath : placedDocId(oldPath);
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text, "utf8");
  }
  return root;
}

function bothLayouts(files: Record<string, string>): Record<Layout, string> {
  return { old: buildTree("old", files), moved: buildTree("moved", files) };
}

const snapshotText = (path: string): string => readFileSync(join(snapshotRoot, path), "utf8");

const DESIGN_DOC = [
  "---",
  "layer: L6",
  "sub_doc: function-spec",
  "status: draft",
  "---",
  "# x",
].join("\n");
const L7_DOC = [
  "---",
  "layer: L7",
  "status: draft",
  "---",
  "# L7",
  "| CANDIDATE-U-X-001 | a |",
].join("\n");
const L12_DOC = [
  "---",
  "layer: L12",
  "status: draft",
  "---",
  "# L12",
  "",
  "人が操作する手順。",
].join("\n");

const VMODEL_FILES: Record<string, string> = {
  "dev/docs/governance/vmodel-document-catalog.md": "# catalog\n",
  "dev/docs/governance/vmodel-document-scale-profiles.md": "# scale\n",
  "dev/docs/governance/vmodel-typed-spec-definitions.md": "# typed\n",
  "dev/docs/governance/vmodel-agent-contracts.md": "# agents\n",
  "dev/docs/governance/vmodel-refactor-qa-release-gates.md": "# gates\n",
  "dev/docs/design/harness/L6-function-design/x.md": DESIGN_DOC,
  "dev/docs/test-design/harness/L7-unit/L7-unit-test-design.md": L7_DOC,
  "dev/docs/test-design/harness/L12-acceptance/L12-acceptance-test-design.md": L12_DOC,
};

describe("#2876 A1: V-model の層 root を読む loader の移動後の件数", () => {
  it("CANDIDATE-U-VMRELOC-001: spec-ir は移動後も governance・design・test-design を同じ種別と件数で読む", () => {
    const roots = bothLayouts(VMODEL_FILES);
    const kinds = (root: string) =>
      loadSpecIrSources(root)
        .map((source) => source.kind)
        .sort();
    expect(kinds(roots.old)).toHaveLength(8);
    expect(kinds(roots.moved)).toEqual(kinds(roots.old));
  });

  it("CANDIDATE-U-VMRELOC-002: placeholder-deps と sub-doc-schema-integrity は移動後も同じ件数を読む", () => {
    const roots = bothLayouts(VMODEL_FILES);
    expect(loadPlaceholderDepsDocs(roots.old)).toHaveLength(3);
    expect(loadPlaceholderDepsDocs(roots.moved)).toHaveLength(3);
    expect(loadSubDocSchemaIntegrityInput(roots.old).docs).toHaveLength(1);
    expect(loadSubDocSchemaIntegrityInput(roots.moved).docs).toHaveLength(1);
  });

  it("CANDIDATE-U-VMRELOC-003: ddd-tdd-rules と acceptance-human-step は層 dir の下の L7・L12 を再帰で読む", () => {
    const roots = bothLayouts(VMODEL_FILES);
    expect(loadDddTddInputs(roots.old).l7Text).toContain("CANDIDATE-U-X-001");
    expect(loadDddTddInputs(roots.moved).l7Text).toBe(loadDddTddInputs(roots.old).l7Text);
    const violations = (root: string) =>
      checkAcceptanceHumanStep(root)
        .violations.filter((violation) => violation.rule === "human_step_phrase")
        .map((violation) => violation.line);
    expect(violations(roots.old).length).toBeGreaterThan(0);
    expect(violations(roots.moved)).toEqual(violations(roots.old));
  });

  it("CANDIDATE-U-VMRELOC-004: db-projection-coverage は移動後の physical-data.md を読む", () => {
    const path = "dev/docs/design/harness/L5-detailed-design/physical-data.md";
    const roots = bothLayouts({ [path]: snapshotText(path) });
    expect(loadDbProjectionRequirements(roots.moved)).toEqual(
      loadDbProjectionRequirements(roots.old),
    );
  });

  it("CANDIDATE-U-VMRELOC-005: projection-writer は移動後も screens と screen_trace を同じ件数で投影する", () => {
    const list = "dev/docs/design/harness/L2-screen/screen-list.md";
    const req = "dev/docs/design/harness/L1-requirements/screen-requirements.md";
    const roots = bothLayouts({ [list]: snapshotText(list), [req]: snapshotText(req) });
    const counts = (root: string) => {
      const db = openHarnessDb(":memory:", { repoRoot: root });
      try {
        rebuildHarnessDb({ repoRoot: root, db, skipTokenTelemetry: true });
        const count = (table: string) =>
          (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
        return { screens: count("screens"), trace: count("screen_trace") };
      } finally {
        db.close();
      }
    };
    const old = counts(roots.old);
    expect(old.screens).toBeGreaterThan(0);
    expect(old.trace).toBeGreaterThan(0);
    expect(counts(roots.moved)).toEqual(old);
  });
});
