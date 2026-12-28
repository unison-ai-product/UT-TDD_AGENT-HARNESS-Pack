/**
 * 配布 template・asset root・governance の新旧両配置対応 (issue #2876 A5)。
 * 契約: dev/docs/design/harness/L6-function-design/template-governance-dual-root.md
 * oracle: dev/docs/test-design/harness/L7-unit/L7-template-governance-dual-root-test-design.md (CANDIDATE-U-TGROOT-*)
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeAssetDrift, loadAssetDriftInput } from "../src/lint/asset-drift.ts";
import {
  resolvePackBuildInputMappings,
  selectPackBuildInputs,
} from "../src/setup/pack-build-inputs.ts";
import { VMODEL_TEMPLATE_C1_NAMES } from "../src/setup/vmodel-template-assets.ts";
import { writeVModelTemplates } from "../src/setup/vmodel-template-writer.ts";
import {
  placedAuthoringSourcePath,
  placedRootDir,
  resolveTemplateSourcePath,
  selectTemplateSourcePath,
} from "../src/shared/design-root.ts";
import { gitTextRaw } from "./support/git.ts";
import { pathBeforeMove } from "./support/path-before-move.ts";
import { removeTestTree } from "./support/temp-tree.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

// 実際の build 経路 (#2874) を呼ぶ。scripts は .mjs なので動的 import にする (build-node-aliases.test.ts と同じ形)。
const builderModuleSpecifier: string = "../scripts/build-node.mjs";
const { buildNodeAliasSources } = (await import(builderModuleSpecifier)) as {
  buildNodeAliasSources: (treePaths: readonly string[]) => Record<string, string>;
};

const CATALOG = "docs/governance/vmodel-document-catalog.md";
const C1_NAMES = [...VMODEL_TEMPLATE_C1_NAMES, CATALOG];
// 旧 root の残り file (TRN-011 で移動しない)。移動後も旧 root が実在する状態を作る。
const OLD_ROOT_LEFTOVER = "docs/templates/adapter/README.md";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) removeTestTree(root);
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-tgroot-"));
  roots.push(root);
  return root;
}

function put(root: string, rel: string, text: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** 旧配置の path を移動後の配置へ写す。写せない path はそのまま (移動しない file)。 */
function moved(path: string): string {
  return placedAuthoringSourcePath(path) ?? path;
}

/** 旧配置の dir 配下の path を、dir 単位の写し (§4.1) で移動後の配置へ写す。 */
function movedUnder(oldRoot: string, path: string): string {
  const placed = placedRootDir(oldRoot);
  if (placed === null) throw new Error(`no placed root for ${oldRoot}`);
  return `${placed}${path.slice(oldRoot.length)}`;
}

/** 追跡 path 全体の写し。skills は dir 単位の行 (§4.1) で写す (classifyTargetPlacement では引けない)。 */
function movedTrackedPath(path: string): string {
  return path.startsWith("skills/") ? movedUnder("skills", path) : moved(path);
}

let snapshotTree: string[] | undefined;
function snapshotTrackedPaths(): string[] {
  snapshotTree ??= gitTextRaw(headSnapshotRoot(), "ls-files", "-z").split("\0").filter(Boolean);
  return snapshotTree;
}

describe("template-governance dual root (#2876 A5)", () => {
  it("CANDIDATE-U-TGROOT-001: template の source は写した path が実在すればそれ、無ければ C1 名", () => {
    const inputs = [
      "docs/templates/vmodel/L4-data.md",
      "docs/templates/vmodel/L8-integration-test-design.md", // v3.1 の番号の C1 名 (Pack の契約で固定)
      "docs/templates/vmodel/README.md",
      CATALOG,
    ];
    const placed = [
      "product/parts/templates/design/L4-data.md",
      "product/parts/templates/test-design/L9-integration-test-design.md",
      "product/parts/templates/README.md",
      "dev/docs/governance/vmodel-document-catalog.md",
    ];
    const run = (exists: (path: string) => boolean) =>
      inputs.map((path) => selectTemplateSourcePath(path, exists));
    const oldOnly = new Set(inputs);
    const newOnly = new Set(placed);
    expect(run((path) => oldOnly.has(path))).toEqual(inputs);
    expect(run((path) => newOnly.has(path))).toEqual(placed);
    expect(run(() => true)).toEqual(placed);
    expect(run(() => false)).toEqual(inputs);
  });

  it("CANDIDATE-U-TGROOT-002: 旧配置と移動後の配置で writeVModelTemplates の書き出しが同じ", () => {
    const snapshot = headSnapshotRoot();
    const oldRoot = tempRoot();
    const newRoot = tempRoot();
    for (const c1 of C1_NAMES) {
      // 実 repo の配置 (移動の前後) によらず読めるよう、読み取り元は解決した path にする。
      // fixture に置く名前だけを C1 名 (旧配置) と写した path (移動後の配置) にする。
      const text = readFileSync(join(snapshot, resolveTemplateSourcePath(snapshot, c1)), "utf8");
      put(oldRoot, c1, text);
      put(newRoot, moved(c1), text);
    }
    put(newRoot, OLD_ROOT_LEFTOVER, "# adapter\n");
    expect(existsSync(join(newRoot, "docs/templates/vmodel"))).toBe(false);

    const oldResult = writeVModelTemplates({ repoRoot: oldRoot, required: true });
    const newResult = writeVModelTemplates({ repoRoot: newRoot, required: true });

    expect(oldResult.written.length).toBeGreaterThan(0);
    expect(newResult.written).toEqual(oldResult.written);
    for (const path of oldResult.written) {
      expect(readFileSync(join(newRoot, path), "utf8")).toBe(
        readFileSync(join(oldRoot, path), "utf8"),
      );
    }
  });

  it("CANDIDATE-U-TGROOT-003: build の入力は旧配置と移動後の tree で C1 名の集合と件数が同じ", () => {
    // 移動後の checkout でも旧配置と比べられるように、追跡 path は移動前の名前に戻してから使う。
    const tree = snapshotTrackedPaths().map(pathBeforeMove);
    const movedTree = tree.map(movedTrackedPath);
    const before = resolvePackBuildInputMappings({ c1Names: C1_NAMES, treePaths: tree });
    const after = resolvePackBuildInputMappings({ c1Names: C1_NAMES, treePaths: movedTree });
    if (!before.ok || !after.ok) throw new Error(JSON.stringify({ before, after }));
    const names = (mappings: readonly { c1Name: string }[]) => mappings.map((m) => m.c1Name);
    expect(before.mappings).toHaveLength(C1_NAMES.length);
    expect(names(after.mappings)).toEqual(names(before.mappings));
    // 旧側と新側が同じ配置どうしになっていないこと。
    for (const { c1Name, sourcePath } of before.mappings) expect(sourcePath).toBe(c1Name);
    for (const { c1Name, sourcePath } of after.mappings) expect(sourcePath).toBe(moved(c1Name));
    expect(after.mappings.filter((m) => m.sourcePath.startsWith("docs/templates/vmodel/"))).toEqual(
      [],
    );

    // 実際の build 経路 (dev/scripts/build-node.mjs の buildNodeAliasSources。#2874 で
    // createPackSourceMappingResolver を直接呼ぶ形) で、alias の集合が移動の前後で同じこと。
    const aliasBefore = buildNodeAliasSources(tree);
    const aliasAfter = buildNodeAliasSources(movedTree);
    const vmodelKeys = (aliases: Record<string, string>) =>
      Object.keys(aliases)
        .filter((key) => key.startsWith("ut-tdd-vmodel-"))
        .sort();
    expect(vmodelKeys(aliasBefore)).toHaveLength(C1_NAMES.length);
    expect(vmodelKeys(aliasAfter)).toEqual(vmodelKeys(aliasBefore));
    expect(Object.keys(aliasAfter).sort()).toEqual(Object.keys(aliasBefore).sort());
    for (const key of vmodelKeys(aliasAfter)) {
      expect(aliasAfter[key]?.startsWith("docs/templates/vmodel/")).toBe(false);
    }

    // build-node の本文: 旧配置の接頭辞で git ls-files を絞らず、共有 resolver を呼ぶ。
    const builderPath = "dev/scripts/build-node.mjs";
    const builder = readFileSync(join(headSnapshotRoot(), builderPath), "utf8");
    // 相対 import の段数は builder の置き場で決まる。
    const up = "../".repeat(builderPath.split("/").length - 1);
    expect(builder.startsWith(`import "${up}src/runtime/windows-hide.ts";`)).toBe(true);
    expect(builder).toContain("createPackSourceMappingResolver");
    expect(builder).not.toMatch(/"ls-files",[^\]]*"docs\/templates\/vmodel"/);
  });

  it("CANDIDATE-U-TGROOT-004: pack の入力は旧配置と移動後の tree で同じ件数、両方あれば止める", () => {
    const tree = snapshotTrackedPaths().map(pathBeforeMove);
    const movedTree = tree.map(moved);
    const before = selectPackBuildInputs(tree);
    const after = selectPackBuildInputs(movedTree);
    if (!before.ok || !after.ok) throw new Error(JSON.stringify({ before, after }));
    expect(after.paths).toHaveLength(before.paths.length);
    for (const { c1Name, sourcePath } of before.mappings) expect(sourcePath).toBe(c1Name);
    const templates = after.mappings.filter((m) => m.c1Name.startsWith("docs/templates/vmodel/"));
    expect(templates.length).toBeGreaterThan(0);
    for (const { c1Name, sourcePath } of templates) expect(sourcePath).toBe(moved(c1Name));
    expect(templates.some((m) => m.sourcePath.startsWith("docs/templates/vmodel/"))).toBe(false);

    const both = selectPackBuildInputs([...new Set([...tree, ...movedTree])]);
    expect(both.ok).toBe(false);
  });

  it("CANDIDATE-U-TGROOT-005: dir の写しは path 形の行がちょうど 1 つのときだけ", () => {
    expect(placedRootDir("skills")).toBe("product/parts/skills");
    expect(placedRootDir("docs/templates/prompts")).toBe("product/parts/templates/prompts");
    expect(placedRootDir("docs/governance")).toBe("dev/docs/governance");
    expect(placedRootDir("docs/templates/vmodel")).toBeNull();
    expect(placedRootDir("docs/adr")).toBeNull();
  });

  it("CANDIDATE-U-TGROOT-006: asset-drift は旧配置と移動後の配置で件数・root 数・違反が同じ", () => {
    const legacyName = ["ai", "dev", "kit", "vscode"].join("-");
    const files: Record<string, string> = {
      ".claude/agent-memory/a.md": "agent memory",
      "skills/one.md": "name: one",
      "skills/two.md": "name: two",
      "skills/three.md": `see ${legacyName} for history`,
      "docs/templates/prompts/p1.md": "prompt one",
      "docs/templates/prompts/p2.md": "prompt two",
    };
    const oldRoot = tempRoot();
    const newRoot = tempRoot();
    for (const [path, text] of Object.entries(files)) {
      put(oldRoot, path, text);
      const target = path.startsWith("skills/")
        ? movedUnder("skills", path)
        : path.startsWith("docs/templates/prompts/")
          ? movedUnder("docs/templates/prompts", path)
          : path;
      put(newRoot, target, text);
    }
    put(newRoot, OLD_ROOT_LEFTOVER, "# adapter\n");

    const oldInput = loadAssetDriftInput(oldRoot);
    const newInput = loadAssetDriftInput(newRoot);
    expect(oldInput.assets).toHaveLength(6);
    expect(newInput.assets).toHaveLength(6);
    expect(newInput.skillDocCount).toBe(oldInput.skillDocCount);
    expect(newInput.enrolledRootCount).toBe(oldInput.enrolledRootCount);
    expect(newInput.assets.map((a) => a.path).sort()).toEqual(
      oldInput.assets
        .map((a) =>
          a.path.startsWith("skills/")
            ? movedUnder("skills", a.path)
            : a.path.startsWith("docs/templates/prompts/")
              ? movedUnder("docs/templates/prompts", a.path)
              : a.path,
        )
        .sort(),
    );
    const kinds = (input: ReturnType<typeof loadAssetDriftInput>) =>
      analyzeAssetDrift(input)
        .violations.map((v) => v.kind)
        .sort();
    expect(kinds(oldInput).length).toBeGreaterThan(0);
    expect(kinds(newInput)).toEqual(kinds(oldInput));
  });

  it("CANDIDATE-U-TGROOT-007: asset-drift の skills root は新配置が先、どれも無ければ docs/skills", () => {
    const both = tempRoot();
    const placedSkills = placedRootDir("skills") as string;
    put(both, `${placedSkills}/new.md`, "name: new");
    put(both, "skills/old.md", "name: old");
    const bothInput = loadAssetDriftInput(both);
    expect(bothInput.assets.filter((a) => a.type === "skill").map((a) => a.path)).toEqual([
      `${placedSkills}/new.md`,
    ]);

    const none = tempRoot();
    put(none, ".claude/agent-memory/a.md", "agent memory");
    const noneInput = loadAssetDriftInput(none);
    expect(noneInput.skillRootExists).toBe(false);
    expect(noneInput.enrolledRootCount).toBe(1);
    const empty = analyzeAssetDrift(noneInput).violations.filter(
      (v) => v.kind === "empty-docs-skills",
    );
    expect(empty).toHaveLength(1);
    expect(empty[0]?.path).toBe("docs/skills");
  });

  it("CANDIDATE-U-TGROOT-008: 実 repo で C1 名が全て実 file に解決し、skill が下限以上ある", () => {
    const snapshotRepo = headSnapshotRoot();
    const resolved = C1_NAMES.map((c1) => resolveTemplateSourcePath(snapshotRepo, c1));
    expect(resolved).toHaveLength(VMODEL_TEMPLATE_C1_NAMES.length + 1);
    for (const path of resolved) expect(statSync(join(snapshotRepo, path)).isFile()).toBe(true);
    expect(loadAssetDriftInput(snapshotRepo).skillDocCount).toBeGreaterThanOrEqual(60);
  });
});
