/**
 * #2876: 移動先が未決で旧 root に残る文書 (TRANSITIONAL_PLACEMENT_ROWS) を、root 全体を読む検査から
 * 落とさないことを確かめる (L6 vmodel-root-dual-candidate.md §4.3)。一時 tree だけを使い、実 repo は読まない。
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { baselineGates } from "../src/feedback/baseline-conflict.ts";
import { checkDocSplit, loadDocSplitSources } from "../src/lint/doc-split-inputs.ts";
import { loadGateConfirmDocs } from "../src/lint/gate-confirm.ts";
import { loadPlaceholderDepsDocs } from "../src/lint/placeholder-deps.ts";
import { loadScreenImplPairFreezeInput } from "../src/lint/screen-impl-pair-freeze.ts";
import { loadSubDocSchemaIntegrityInput } from "../src/lint/sub-doc-schema-integrity.ts";
import { loadSubDocSectionStructureInput } from "../src/lint/sub-doc-section-structure.ts";
import {
  isVModelDocPath,
  listVModelDocPaths,
  resolveVModelRoots,
} from "../src/shared/design-root.ts";
import { placedDocId } from "../src/shared/dual-root-docs.ts";
import { loadSpecIrSources } from "../src/state-db/spec-ir-projections.ts";
import { loadPairDocs } from "../src/vmodel/lint.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const OLD_DESIGN = "docs/design/harness";
const OLD_TEST = "docs/test-design/harness";
const NEW_DESIGN = `dev/${OLD_DESIGN}`;
const NEW_TEST = `dev/${OLD_TEST}`;
const VISUAL = `${OLD_DESIGN}/L10-ux/visual-design.md`; // v3.1 の番号のまま残す経過措置の path (O-08)
const CONSUMER_UX = "docs/design/L10-ux/x.md"; // v3.1 の番号の導入先の path
const PROPOSAL = `${OLD_TEST}/proposal-document-coverage-routing.md`;
const SCREEN_LIST = `${OLD_DESIGN}/L2-screen/screen-list.md`;

type Files = Record<string, string>;

const doc = (layer: string, status = "draft"): string =>
  `---\nlayer: ${layer}\nsub_doc: report\nstatus: ${status}\n---\n# x\n`;

/** 旧配置の path で書いた設計文書。N では placedDocId の path に置く (残置 2 件は動かない)。 */
const DESIGN_DOCS: Files = {
  [`${OLD_DESIGN}/L1-requirements/a.md`]: doc("L1"),
  [SCREEN_LIST]: doc("L2"),
  [`${OLD_DESIGN}/L3-functional/a.md`]: doc("L3"),
  [`${OLD_DESIGN}/L4-basic-design/a.md`]: doc("L4"),
  [`${OLD_DESIGN}/L5-detailed-design/a.md`]: doc("L5"),
  [`${OLD_DESIGN}/L6-function-design/a.md`]: doc("L6"),
  [VISUAL]: doc("L10", "placeholder"),
};
const TEST_DOCS: Files = {
  [`${OLD_TEST}/L7-a-test-design.md`]: doc("L7"),
  [PROPOSAL]: doc("L12"),
};
const ALL_DOCS: Files = { ...DESIGN_DOCS, ...TEST_DOCS };

const tempRoots: string[] = [];

afterAll(() => {
  for (const root of tempRoots) removeTestTree(root);
});

function tree(files: Files): string {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-vmodel-residual-"));
  tempRoots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text, "utf8");
  }
  return root;
}

const placed = (files: Files): Files =>
  Object.fromEntries(Object.entries(files).map(([path, text]) => [placedDocId(path), text]));

/** 移動前の fixture O と、移動後の fixture N。extra は書いた path のまま両方へ足す。 */
const treeO = (over: Files = {}, extra: Files = {}): string =>
  tree({ ...ALL_DOCS, ...over, ...extra });
const treeN = (over: Files = {}, extra: Files = {}): string =>
  tree({ ...placed({ ...ALL_DOCS, ...over }), ...extra });

const ids = (paths: Iterable<string>): string[] => [...paths].map(placedDocId).sort();
const listed = (root: string) => {
  const { designRoot, testDesignRoot } = resolveVModelRoots(root);
  return {
    design: listVModelDocPaths(root, designRoot),
    test: listVModelDocPaths(root, testDesignRoot),
  };
};

describe("旧 root に残す登録済みの文書を対象に含める (vmodel-root-dual-candidate.md §4.3)", () => {
  it("CANDIDATE-U-VROOT-016: 新 harness root のときだけ、経過措置の行に当たる旧 root の path を足す", () => {
    const designCases: [string, boolean][] = [
      [`${NEW_DESIGN}/L5-detailed-design/a.md`, true],
      [VISUAL, true],
      [`${OLD_DESIGN}/L10-ux/sub/x.md`, true], // v3.1 の番号のまま残す経過措置の path (O-08)
      [`${OLD_DESIGN}/L5-detailed-design/leftover.md`, false],
      [`${OLD_DESIGN}/README.md`, false],
      [`${OLD_DESIGN}/L10-ux-copy/x.md`, false], // v3.1 の番号に似せた path (経過措置に当てない入力)
      [PROPOSAL, false],
    ];
    for (const [path, expected] of designCases)
      expect([path, isVModelDocPath(path, NEW_DESIGN)]).toEqual([path, expected]);
    const testCases: [string, boolean][] = [
      [PROPOSAL, true],
      [`${OLD_TEST}/proposal-document-coverage-routing-copy.md`, false],
      [`${OLD_TEST}/sub/L7-x-test-design.md`, false],
    ];
    for (const [path, expected] of testCases)
      expect([path, isVModelDocPath(path, NEW_TEST)]).toEqual([path, expected]);
    expect(isVModelDocPath(VISUAL, OLD_DESIGN)).toBe(true);
    expect(isVModelDocPath(`${OLD_DESIGN}/L5-detailed-design/leftover.md`, OLD_DESIGN)).toBe(true);
    expect(isVModelDocPath(CONSUMER_UX, "docs/design")).toBe(true);
  });

  it("CANDIDATE-U-VROOT-017: 新 root の全件と残置の .md だけを、旧 root の path のまま昇順で返す", () => {
    const root = treeN(
      {},
      {
        [`${OLD_DESIGN}/L5-detailed-design/leftover.md`]: doc("L5"),
        [`${OLD_DESIGN}/README.md`]: "# readme\n",
        [`${OLD_TEST}/sub/L7-x-test-design.md`]: doc("L7"),
        "docs/design/stray.md": doc("L5"),
        [`${OLD_TEST}/resource-kernel-fixture-manifest.yaml`]: "a: 1\n",
      },
    );
    const { design, test } = listed(root);
    expect(design).toEqual(Object.keys(placed(DESIGN_DOCS)).sort());
    expect(design).toContain(VISUAL);
    expect(test).toEqual(Object.keys(placed(TEST_DOCS)).sort());
    expect(test).toContain(PROPOSAL);
  });

  it("CANDIDATE-U-VROOT-018: 旧配置・consumer では root 配下の全件のまま、root ごとに判定する", () => {
    expect(listed(treeO())).toEqual({
      design: Object.keys(DESIGN_DOCS).sort(),
      test: Object.keys(TEST_DOCS).sort(),
    });
    const consumer = {
      [CONSUMER_UX]: doc("L10"),
      "docs/design/L5-detailed-design/y.md": doc("L5"),
      "docs/test-design/L7-z.md": doc("L7"),
    };
    expect(listed(tree(consumer))).toEqual({
      design: [CONSUMER_UX, "docs/design/L5-detailed-design/y.md"],
      test: ["docs/test-design/L7-z.md"],
    });
    expect(listed(tree({ ...placed(DESIGN_DOCS), ...TEST_DOCS }))).toEqual({
      design: Object.keys(placed(DESIGN_DOCS)).sort(),
      test: Object.keys(TEST_DOCS).sort(),
    });
    expect(listed(tree({}))).toEqual({ design: [], test: [] });
  });

  it("CANDIDATE-U-VROOT-018: root が無い以外の読み取り失敗は、空にせず投げる", () => {
    const root = tree({ "docs/design": "dir ではなく file\n" });
    expect(() => listVModelDocPaths(root, "docs/design")).toThrow(/ENOTDIR/);
  });

  const readers: [string, Files, (root: string) => string[]][] = [
    ["loadGateConfirmDocs", ALL_DOCS, (root) => loadGateConfirmDocs(root).docs.map((d) => d.file)],
    ["loadPairDocs", ALL_DOCS, (root) => loadPairDocs(root).map((d) => d.path)],
    [
      "loadDocSplitSources",
      ALL_DOCS,
      (root) => loadDocSplitSources(root).sources.map((d) => d.path),
    ],
    ["loadSpecIrSources", ALL_DOCS, (root) => loadSpecIrSources(root).map((d) => d.path)],
    [
      "loadPlaceholderDepsDocs",
      ALL_DOCS,
      (root) => loadPlaceholderDepsDocs(root).map((d) => d.path),
    ],
    [
      "loadSubDocSchemaIntegrityInput",
      DESIGN_DOCS,
      (root) => loadSubDocSchemaIntegrityInput(root).docs.map((d) => d.path),
    ],
    [
      "loadSubDocSectionStructureInput",
      DESIGN_DOCS,
      (root) => loadSubDocSectionStructureInput(root).plans.map((d) => d.planId),
    ],
  ];
  it.each(
    readers,
  )("CANDIDATE-U-VROOT-019: %s は移動の前後で同じ文書を読む", (_name, docs, read) => {
    const read1 = (root: string): string[] =>
      ids(
        read(root).map((path) =>
          (isAbsolute(path) ? relative(root, path) : path).replaceAll("\\", "/"),
        ),
      );
    const expected = ids(Object.keys(docs));
    expect(read1(treeO())).toEqual(expected);
    expect(read1(treeN())).toEqual(expected);
  });

  it("CANDIDATE-U-VROOT-020: 残置文書も layer-doc の上限で判定し、旧 root の L6 は対象に戻さない", () => {
    const over = "x\n".repeat(1201);
    const root = treeN({ [VISUAL]: over, [PROPOSAL]: over });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init", "-b", "main");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "VModel Residual Test");
    git("add", "-A");
    git("commit", "-m", "fixture");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    expect(
      checkDocSplit(root)
        .findings.map((item) => [item.path, item.kind, item.reason])
        .sort(),
    ).toEqual([
      [VISUAL, "doc-split-required", "new-doc-over-limit"],
      [PROPOSAL, "doc-split-required", "new-doc-over-limit"],
    ]);
    const gate = baselineGates(root).find((item) => item.name === "doc-split");
    const scoped = [VISUAL, PROPOSAL, `${OLD_DESIGN}/L6-function-design/x.md`];
    expect(scoped.map((path) => gate?.inScope(path))).toEqual([true, true, false]);
  });

  it("CANDIDATE-U-VROOT-021: next_pair_freeze の到達は、残置文書の dir も含めて先頭の層 dir で決める", () => {
    const list = "---\nlayer: L2\nstatus: confirmed\nnext_pair_freeze: L10\n---\n# list\n";
    const reached = (root: string): boolean =>
      loadScreenImplPairFreezeInput(root).pairFreezeReached;
    for (const build of [treeO, treeN]) {
      expect(reached(build({ [SCREEN_LIST]: list, [VISUAL]: doc("L10", "confirmed") }))).toBe(true);
      expect(reached(build({ [SCREEN_LIST]: list }))).toBe(false);
    }
    const inner = { [`${NEW_DESIGN}/L6-function-design/L10-x.md`]: doc("L6", "confirmed") };
    expect(reached(treeN({ [SCREEN_LIST]: list }, inner))).toBe(false);
  });
});
