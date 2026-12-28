import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkL6Completion } from "../src/doctor/process-quality.ts";
import { analyzeL6Completion, loadL6CompletionInputs } from "../src/lint/l6-completion.ts";
import { TARGET_PLACEMENT_ROWS } from "../src/schema/file-placement-table.ts";
import { dualRootDirs, layerFileDirs } from "../src/shared/dual-root-docs.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// 配置の dir は断片から組み立てる。再編の codemod が path の literal を書き換えても、新旧の両方を固定するため。
const OLD_ROOT = ["docs", "test-design", "harness"].join("/");
const NEW_ROOT = ["dev", OLD_ROOT].join("/");
const NEW_L7 = `${NEW_ROOT}/L7-unit`;
const OLD_L6 = ["docs", "design", "harness", "L6-function-design"].join("/");
const NEW_L6 = ["dev", OLD_L6].join("/");
const GOVERNANCE = ["docs", "governance"].join("/");
const NAMES = ["alpha", "beta"] as const;

type Files = Record<string, string>;

const l6Text = (name: string, pairDir: string): string =>
  [
    "---",
    "status: confirmed",
    "issue: 2843",
    `pair_artifact: ${pairDir}/L7-${name}-test-design.md`,
    "---",
    "L6 contract marker: resolve(input: string) => Result. DbC pre/post. Oracle U-FIX-001.",
    "",
  ].join("\n");

const l7Text = (name: string): string =>
  [
    "---",
    "layer: L6",
    "executed_at_layer: L7",
    "artifact_type: test_design",
    "status: confirmed",
    "---",
    `${name}.md`,
    "",
  ].join("\n");

/** L6 2 件と、その対の L7 2 件を指定の dir に置いた tree。pairDir は L6 が指す dir。 */
function layout(l6Dir: string, l7Dir: string, pairDir = l7Dir): Files {
  // gate 文書の読み先は本 test の対象外。どちらの配置を読む実装でも条件が同じになるよう、両方に置く。
  const files: Files = Object.fromEntries(
    dualRootDirs(GOVERNANCE).map((dir) => [
      `${dir}/gate-design.md`,
      "| Gate | Status | Evidence |\n|---|---|---|\n| G6 | PASS | fixture |\n",
    ]),
  );
  for (const name of NAMES) {
    files[`${l6Dir}/${name}.md`] = l6Text(name, pairDir);
    files[`${l7Dir}/L7-${name}-test-design.md`] = l7Text(name);
  }
  return files;
}

function withTree<T>(files: Files, run: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-l6-dual-root-"));
  try {
    for (const [rel, text] of Object.entries(files)) {
      const path = join(root, ...rel.split("/"));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, "utf8");
    }
    return run(root);
  } finally {
    removeTestTree(root);
  }
}

function evaluate(files: Files) {
  return withTree(files, (root) => {
    const inputs = loadL6CompletionInputs(root);
    return {
      l7Paths: (inputs.l7Docs ?? []).map((doc) => doc.path).sort(),
      result: analyzeL6Completion(inputs),
      check: checkL6Completion(root),
    };
  });
}

const l7Paths = (dir: string): string[] => NAMES.map((name) => `${dir}/L7-${name}-test-design.md`);
const l6Paths = (dir: string): string[] => NAMES.map((name) => `${dir}/${name}.md`);

describe("L6 completion reads L7 test designs in the old and the new placement", () => {
  it.each([
    ["old", OLD_L6, OLD_ROOT],
    ["new", NEW_L6, NEW_L7],
  ])("CANDIDATE-U-VROOT-010: the %s placement is read in full and becomes ready", (_label, l6Dir, l7Dir) => {
    const { l7Paths: read, result, check } = evaluate(layout(l6Dir, l7Dir));
    expect(read).toEqual(l7Paths(l7Dir));
    expect(result.totalDocs).toBe(NAMES.length);
    expect(result.missingDocPairArtifacts).toEqual([]);
    expect(result.missingL7DocRefs).toEqual([]);
    expect(check.ok).toBe(true);
  });

  it.each([
    ["old", OLD_L6, OLD_ROOT],
    ["new", NEW_L6, NEW_L7],
  ])("CANDIDATE-U-VROOT-011: one missing L7 document in the %s placement is reported", (_label, l6Dir, l7Dir) => {
    const files = layout(l6Dir, l7Dir);
    delete files[`${l7Dir}/L7-alpha-test-design.md`];
    const { result, check } = evaluate(files);
    expect(result.missingDocPairArtifacts).toEqual([`${l6Dir}/alpha.md`]);
    expect(result.missingL7DocRefs).toEqual([`${l6Dir}/alpha.md`]);
    expect(check.ok).toBe(false);
  });

  it.each([
    ["old", OLD_L6, OLD_ROOT],
    ["new", NEW_L6, NEW_L7],
  ])("CANDIDATE-U-VROOT-011: zero L7 documents in the %s placement never pass", (_label, l6Dir, l7Dir) => {
    const files = layout(l6Dir, l7Dir);
    for (const path of l7Paths(l7Dir)) delete files[path];
    // root は残り、対象の文書だけが 0 件の状態を作る。
    files[`${l7Dir}/notes.md`] = "no test design here\n";
    const { l7Paths: read, result, check } = evaluate(files);
    expect(read).toEqual([]);
    expect(result.missingDocPairArtifacts).toEqual(l6Paths(l6Dir));
    expect(result.freezeInputReady).toBe(false);
    expect(check.ok).toBe(false);
  });

  it.each([
    ["another layer", `${NEW_ROOT}/L8-as-built`],
    ["the new root itself", NEW_ROOT],
    ["a nested directory", `${NEW_L7}/nested`],
    ["a nested old directory", `${OLD_ROOT}/L7-unit`],
  ])("CANDIDATE-U-VROOT-012: L7 documents placed in %s are not accepted", (_label, wrongDir) => {
    // 対の参照も誤った dir を指す。path の形だけで拒否されることを、読み取り結果とは別に確かめる。
    const { result, check } = evaluate(layout(NEW_L6, wrongDir));
    expect(result.missingDocPairArtifacts).toEqual(l6Paths(NEW_L6));
    expect(check.ok).toBe(false);

    const supplied = analyzeL6Completion({
      l6Docs: NAMES.map((name) => ({
        path: `${NEW_L6}/${name}.md`,
        text: l6Text(name, wrongDir),
      })),
      l6Plans: [],
      l7Text: "",
      l7Docs: NAMES.map((name) => ({
        path: `${wrongDir}/L7-${name}-test-design.md`,
        text: l7Text(name),
      })),
      gateText: "| G6 | PASS | fixture |",
    });
    expect(supplied.missingDocPairArtifacts).toEqual(l6Paths(NEW_L6));
  });

  it("CANDIDATE-U-VROOT-012: a pair reference left on the old path fails after the move", () => {
    const { l7Paths: read, result, check } = evaluate(layout(NEW_L6, NEW_L7, OLD_ROOT));
    expect(read).toEqual(l7Paths(NEW_L7));
    expect(result.missingDocPairArtifacts).toEqual(l6Paths(NEW_L6));
    expect(check.ok).toBe(false);
  });

  it("CANDIDATE-U-VROOT-013: documents split across both placements are all read", () => {
    const files = layout(NEW_L6, NEW_L7);
    delete files[`${NEW_L7}/L7-beta-test-design.md`];
    files[`${OLD_ROOT}/L7-beta-test-design.md`] = l7Text("beta");
    files[`${NEW_L6}/beta.md`] = l6Text("beta", OLD_ROOT);
    const { l7Paths: read, check } = evaluate(files);
    expect(read).toEqual([
      `${NEW_L7}/L7-alpha-test-design.md`,
      `${OLD_ROOT}/L7-beta-test-design.md`,
    ]);
    expect(check.ok).toBe(true);
  });

  it("CANDIDATE-U-VROOT-013: the same document with different contents in both placements fails", () => {
    const files = layout(NEW_L6, NEW_L7);
    const oldCopy = `${OLD_ROOT}/L7-alpha-test-design.md`;
    files[oldCopy] = l7Text("alpha");
    expect(evaluate(files).check.ok).toBe(true);

    files[oldCopy] = l7Text("alpha").replace("status: confirmed", "status: draft");
    withTree(files, (root) => {
      expect(() => loadL6CompletionInputs(root)).toThrow(/dual_root_doc_conflict/);
      expect(checkL6Completion(root).ok).toBe(false);
    });
  });

  it("CANDIDATE-U-VROOT-014: the L7 directories come from the placement rows or fail", () => {
    expect(layerFileDirs(OLD_ROOT, 7)).toEqual([`${OLD_ROOT}/`, `${NEW_L7}/`]);
    expect(() => layerFileDirs(OLD_ROOT, 99)).toThrow(/layer_file_dir_unresolved/);
    expect(() => layerFileDirs("no/such/dir", 7)).toThrow(/layer_file_dir_unresolved/);

    const row = TARGET_PLACEMENT_ROWS.find(
      (candidate) =>
        candidate.form === "layer-files" &&
        candidate.sourceDir === `${OLD_ROOT}/` &&
        candidate.fromLayer === 7,
    );
    if (!row) throw new Error("fixture precondition: the L7 placement row must exist");
    const other = { ...row, target: `${NEW_ROOT}/L7-other/` };
    for (const rows of [
      [row, other],
      [other, row],
    ]) {
      expect(() => layerFileDirs(OLD_ROOT, 7, rows)).toThrow(/layer_file_dir_unresolved/);
    }
    // 対照: どちらの行も単独なら解決する。例外の原因が複数一致だけであることを確かめる。
    for (const single of [row, other]) {
      expect(layerFileDirs(OLD_ROOT, 7, [single])).toEqual([`${OLD_ROOT}/`, single.target]);
    }
  });

  it("CANDIDATE-U-VROOT-015: the consumer layout is still read directly under its root", () => {
    const consumerL7 = ["docs", "test-design"].join("/");
    const consumerL6 = `${["docs", "design"].join("/")}/L6-function-design`;
    const { l7Paths: read } = evaluate(layout(consumerL6, consumerL7));
    expect(read).toEqual(l7Paths(consumerL7));
  });
});
