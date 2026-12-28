/**
 * #2876 束 A6: ddd-tdd-rules・descent-obligation・readability の単一文書と L6 loader が、
 * #2237 の移動後の配置 (dev/docs/...) でも旧配置と同じ件数と結果を読むことを確かめる回帰テスト。
 * 移動後の path は移動表 (placedDocId) で作り、旧 root の dir は移動後も残る (existsSync が真のまま) 形にする。
 * 診断に出す path は論理名 (旧配置の repo 相対 path) のまま変わらないことも確かめる。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { analyzeDddTddRules, loadDddTddInputs } from "../src/lint/ddd-tdd-rules.ts";
import { loadFrUnitCoverageOracles } from "../src/lint/descent-obligation.ts";
import { loadFreezeReadabilityDocs, loadL6ReadabilityDocs } from "../src/lint/readability.ts";
import { placedDocId } from "../src/shared/dual-root-docs.ts";
import { removeTestTree } from "./support/temp-tree.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

type Layout = "old" | "moved";

const snapshotRoot = headSnapshotRoot();
const tempRoots: string[] = [];

afterAll(() => {
  for (const root of tempRoots) removeTestTree(root);
});

// 旧 root の dir は移動後も残る。
const OLD_ROOTS = [
  "docs/governance",
  "docs/process",
  "docs/design/harness/L6-function-design",
  "docs/test-design/harness",
];

function writeAt(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text, "utf8");
}

/** 旧配置の path で与えた文書を、layout に従って置いた一時 tree を作る。 */
function buildTree(layout: Layout, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), `ut-tdd-a6-${layout}-`));
  tempRoots.push(root);
  for (const dir of OLD_ROOTS) mkdirSync(join(root, dir), { recursive: true });
  for (const [oldPath, text] of Object.entries(files)) {
    writeAt(root, layout === "old" ? oldPath : placedDocId(oldPath), text);
  }
  return root;
}

function bothLayouts(files: Record<string, string>): Record<Layout, string> {
  return { old: buildTree("old", files), moved: buildTree("moved", files) };
}

/** 実 snapshot の文書を論理名 (旧配置の path) で読む。移動後の実体を先に見て、無ければ旧配置を読む。 */
function snapshotText(path: string): string {
  const placed = join(snapshotRoot, placedDocId(path));
  return readFileSync(existsSync(placed) ? placed : join(snapshotRoot, path), "utf8");
}

const POLICY = "docs/governance/ddd-tdd-rules.md";
const L8 = "docs/test-design/harness/L8-integration-test-design.md"; // v3.1 の配置の path
const DDD_TDD_PATHS = [
  POLICY,
  "docs/process/forward/L00-L06-design-phase.md",
  "docs/process/modes/add-feature.md",
  "docs/process/modes/README.md",
  "docs/test-design/harness/L7-unit-test-design.md",
  L8,
];

const FR_COVERAGE = "docs/design/harness/L6-function-design/fr-unit-coverage.md";
const FR_COVERAGE_TEXT = [
  "| FR | L6 spec | unit contract | unit oracle |",
  "|---|---|---|---|",
  "| FR-L1-01 | n/a | `planDraft` validates input. | U-FR-L1-01 |",
  "",
].join("\n");

describe("#2876 A6: lint の単一文書と L6 loader の移動後の件数", () => {
  it("CANDIDATE-U-A6ROOT-001: ddd-tdd-rules は移動後も policy・workflow・L8 を読み、論理名の診断で同じ結果を返す", () => {
    const roots = bothLayouts(Object.fromEntries(DDD_TDD_PATHS.map((p) => [p, snapshotText(p)])));
    const old = loadDddTddInputs(roots.old);
    const moved = loadDddTddInputs(roots.moved);
    expect(old.policy?.ruleIds.length).toBeGreaterThan(0);
    expect(moved.policy).toEqual(old.policy);
    expect(moved.policy?.path).toBe(POLICY);
    expect(old.workflowDocs.every((doc) => doc.exists)).toBe(true);
    expect(moved.workflowDocs).toEqual(old.workflowDocs);
    expect(old.l8Text.length).toBeGreaterThan(0);
    expect(moved.l8Text).toBe(old.l8Text);
    expect(analyzeDddTddRules(moved)).toEqual(analyzeDddTddRules(old));
  });

  it("CANDIDATE-U-A6ROOT-002: ddd-tdd-rules は旧配置に古い文書が残っていても移動後の文書を読む", () => {
    const tree = buildTree("moved", {});
    for (const path of [POLICY, L8]) {
      writeAt(tree, placedDocId(path), snapshotText(path));
      writeAt(tree, path, "# stale\n");
    }
    const inputs = loadDddTddInputs(tree);
    expect(inputs.policy?.text).toBe(snapshotText(POLICY));
    expect(inputs.policy?.path).toBe(POLICY);
    expect(inputs.l8Text).toBe(snapshotText(L8));
  });

  it("CANDIDATE-U-A6ROOT-003: descent-obligation は移動後も fr-unit-coverage.md の U-FR oracle を同じ集合で読む", () => {
    const roots = bothLayouts({ [FR_COVERAGE]: FR_COVERAGE_TEXT });
    const old = [...loadFrUnitCoverageOracles(roots.old)];
    expect(old).toEqual(["FR-L1-01"]);
    expect([...loadFrUnitCoverageOracles(roots.moved)]).toEqual(old);
  });

  it("CANDIDATE-U-A6ROOT-004: readability は移動後も L6 文書を同じ件数と内容で読む", () => {
    const files = {
      "docs/design/harness/L6-function-design/a.md": "# a\n",
      "docs/design/harness/L6-function-design/b.md": "# b\n",
    };
    const roots = bothLayouts(files);
    const texts = (docs: { text: string }[]) => docs.map((doc) => doc.text);
    expect(texts(loadL6ReadabilityDocs(roots.old))).toEqual(["# a\n", "# b\n"]);
    expect(texts(loadL6ReadabilityDocs(roots.moved))).toEqual(["# a\n", "# b\n"]);
    expect(texts(loadFreezeReadabilityDocs(roots.moved))).toEqual(
      texts(loadFreezeReadabilityDocs(roots.old)),
    );
  });
});
