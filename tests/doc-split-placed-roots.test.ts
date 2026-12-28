import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyzeDocSplit, classifyDoc, type DocSplitSource } from "../src/lint/doc-split.ts";
import { checkDocSplit, loadDocSplitSources } from "../src/lint/doc-split-inputs.ts";
import { resolveVModelRoots, type VModelRoots } from "../src/shared/design-root.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// #2876: doc-split の走査 root と種別判定を resolveVModelRoots に揃えた回帰 (L6 consumer-doc-split.md §2・§3)。
// 一時 tree だけを使い、実 repo は読まない。

const lines = (n: number): string => "x\n".repeat(n);
const headings = (n: number): string =>
  Array.from({ length: n }, (_, index) => `## H${index + 1}`).join("\n");

/** harness 内の相対 path → [旧配置の相対 path, 移動後の相対 path, 本文]。移動先は RP §4.1 の目標構造の行に合わせる。 */
const DESIGN_DOCS: ReadonlyArray<[string, string]> = [
  ["L0-planning/plan.md", lines(5)],
  ["L5-detailed-design/layer.md", lines(10)],
  ["L6-function-design/topic-a.md", headings(3)],
  ["L6-function-design/sub/topic-b.md", headings(17)],
];
const TEST_DESIGN_DOCS: ReadonlyArray<[string, string, string]> = [
  ["L7-a-test-design.md", "L7-unit/L7-a-test-design.md", "| U-A-001 | x |\n"],
  ["L8-as-built-test-design.md", "L8-as-built/L8-as-built-test-design.md", lines(3)],
  ["L12-acceptance-test-design.md", "L12-acceptance/L12-acceptance-test-design.md", lines(4)],
];

let scratch = "";
let legacyRoot = "";
let placedRoot = "";

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text, "utf8");
}

function commitWithOrigin(root: string): void {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-b", "main");
  // identity は repo の config へ直接書く (git config を 2 回起動しないため。後の commit も使う)。
  appendFileSync(
    join(root, ".git", "config"),
    "[user]\n\temail = test@example.invalid\n\tname = Doc Split Roots Test\n",
  );
  git("add", "-A");
  git("commit", "-m", "fixture");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
}

function buildTree(root: string, placed: boolean): void {
  const prefix = placed ? "dev/" : "";
  for (const [path, text] of DESIGN_DOCS) write(root, `${prefix}docs/design/harness/${path}`, text);
  for (const [legacy, moved, text] of TEST_DESIGN_DOCS) {
    write(root, `${prefix}docs/test-design/harness/${placed ? moved : legacy}`, text);
  }
  // harness の外の文書は、どちらの配置でも走査しない。
  write(root, "docs/design/stray.md", lines(2000));
  // 移動後も旧 root は残る。残った file を読んで件数を水増ししない。
  if (placed) write(root, "docs/design/harness/L5-detailed-design/leftover.md", lines(2000));
  commitWithOrigin(root);
}

/** 種別ごとの件数。path の root の違いを除いて、2 つの配置を比べる。 */
function classCounts(root: string): Record<string, number> {
  const roots = resolveVModelRoots(root);
  const counts: Record<string, number> = {};
  for (const source of loadDocSplitSources(root).sources) {
    const docClass = String(classifyDoc(source.path, roots));
    counts[docClass] = (counts[docClass] ?? 0) + 1;
  }
  return counts;
}

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "doc-split-placed-roots-"));
  legacyRoot = join(scratch, "legacy");
  placedRoot = join(scratch, "placed");
  buildTree(legacyRoot, false);
  buildTree(placedRoot, true);
  // 2 つの repo で git を 8 回起動する。Windows runner では既定の hook 上限 10 秒を超えた (#2868)。
}, 30_000);

afterAll(() => {
  if (scratch) removeTestTree(scratch);
});

describe("doc-split roots resolved by resolveVModelRoots (#2876)", () => {
  it("CANDIDATE-U-DSROOT-001: reads the same number of documents in the legacy and placed layouts", () => {
    const legacy = loadDocSplitSources(legacyRoot);
    const placed = loadDocSplitSources(placedRoot);
    expect(legacy.unreadable).toEqual([]);
    expect(placed.unreadable).toEqual([]);
    expect(legacy.sources).toHaveLength(DESIGN_DOCS.length + TEST_DESIGN_DOCS.length);
    expect(placed.sources).toHaveLength(legacy.sources.length);
    expect(placed.sources.every((source) => source.path.startsWith("dev/docs/"))).toBe(true);
  });

  it("CANDIDATE-U-DSROOT-002: classifies the placed documents into the same classes", () => {
    const legacy = classCounts(legacyRoot);
    expect(legacy).toEqual({ "l6-topic": 2, "l7-topic": 1, "layer-doc": 4 });
    expect(classCounts(placedRoot)).toEqual(legacy);
  });

  it("CANDIDATE-U-DSROOT-003: reports the same summary and finding kinds in both layouts", () => {
    const legacy = checkDocSplit(legacyRoot);
    const placed = checkDocSplit(placedRoot);
    expect(legacy.messages.at(-1)).toBe("checked=7 over=1 stale=0 baseline=0");
    expect(placed.messages.at(-1)).toBe(legacy.messages.at(-1));
    const shape = (result: ReturnType<typeof checkDocSplit>) =>
      result.findings.map((item) => [item.path.replace(/^dev\//, ""), item.kind, item.reason]);
    expect(shape(placed)).toEqual(shape(legacy));
  });

  it("CANDIDATE-U-DSROOT-004: points the split target at the resolved root", () => {
    const legacy = checkDocSplit(legacyRoot).messages.join("\n");
    const placed = checkDocSplit(placedRoot).messages.join("\n");
    expect(legacy).toContain("docs/design/harness/L6-function-design/h17.md と");
    expect(legacy).not.toContain("dev/docs/");
    expect(placed).toContain("dev/docs/design/harness/L6-function-design/h17.md と");
    expect(placed).toContain("dev/docs/test-design/harness/L7-h17-test-design.md へ分ける");
    expect(placed).not.toContain("split_of");
  });

  it("CANDIDATE-U-DSROOT-005: keeps legacy-root paths out of the placed classification", () => {
    const placed = resolveVModelRoots(placedRoot);
    expect(placed).toEqual({
      designRoot: "dev/docs/design/harness",
      testDesignRoot: "dev/docs/test-design/harness",
    });
    expect(classifyDoc("docs/design/harness/L6-function-design/x.md", placed)).toBeNull();
    expect(classifyDoc("dev/docs/design/harness/L6-function-design/x.md", placed)).toBe("l6-topic");
    expect(classifyDoc("dev/docs/test-design/harness/L7-unit/L7-x.md", placed)).toBe("l7-topic");
    expect(classifyDoc("docs/design/stray.md", resolveVModelRoots(legacyRoot))).toBeNull();
  });
});

describe("doc-split consumer split message (consumer-doc-split.md §3)", () => {
  const consumer: VModelRoots = { designRoot: "docs/design", testDesignRoot: "docs/test-design" };
  const analyze = (sources: readonly DocSplitSource[]) =>
    analyzeDocSplit({
      sources,
      baseline: {},
      previousBaseline: null,
      mergeBaseMeasures: null,
      renames: [],
      roots: consumer,
    });

  it("CANDIDATE-U-DSROOT-006: asks a consumer design entry for a split family and test-design for a dir reference", () => {
    const result = analyze([
      { path: "docs/design/L2-screen/x.md", text: lines(1201) },
      { path: "docs/test-design/L8-x.md", text: lines(1201) },
    ]);
    const design = result.findings.find((item) => item.path === "docs/design/L2-screen/x.md");
    const test = result.findings.find((item) => item.path === "docs/test-design/L8-x.md");
    expect(design?.message).toContain("入口 docs/design/L2-screen/x.md を残したまま");
    expect(design?.message).toContain("split_of: docs/design/L2-screen/x.md");
    expect(design?.message).toContain("design-split-family.md");
    expect(design?.message).not.toContain("docs/design/harness");
    expect(test?.message).toContain("dir の集合参照");
    expect(test?.message).not.toContain("split_of");
  });

  it("CANDIDATE-U-DSROOT-007: keeps the original entry for an over-limit child", () => {
    const entry = "docs/design/L2-screen/x.md";
    const result = analyze([
      { path: entry, text: lines(10) },
      { path: "docs/design/L2-screen/x/part-1.md", text: `split_of: ${entry}\n${lines(1200)}` },
      { path: "docs/design/L2-screen/x/part-2.md", text: `split_of: ${entry}\n${lines(10)}` },
    ]);
    expect(result.findings.map((item) => [item.path, item.reason])).toEqual([
      ["docs/design/L2-screen/x/part-1.md", "new-doc-over-limit"],
    ]);
    const [, second, third] = result.findings[0].message.split("\n");
    expect(second).toContain(`入口 ${entry} を残したまま docs/design/L2-screen/x/`);
    expect(third).toContain(`split_of: ${entry}`);
    expect(result.findings[0].message).not.toContain("split_of: docs/design/L2-screen/x/part-1.md");
    expect(result.findings[0].message).not.toContain("入口 docs/design/L2-screen/x/part-1.md");
  });
});

describe("doc-split across the root move history (#2876)", () => {
  const LEGACY_L6 = "docs/design/harness/L6-function-design/a.md";
  const LEGACY_L7 = "docs/test-design/harness/L7-a-test-design.md";
  const PLACED_L7 = "dev/docs/test-design/harness/L7-unit/L7-a-test-design.md";
  const BASELINE = "docs/governance/doc-split-baseline.json";
  const run = (root: string, ...args: string[]) =>
    execFileSync("git", args, { cwd: root, stdio: "ignore" });

  /** 旧配置を base commit にして origin/main を置き、移動を次の commit にする。 */
  function moveAfterBase(
    label: string,
    base: Record<string, string>,
    move: (root: string) => void,
  ): string {
    const root = join(scratch, label);
    for (const [path, text] of Object.entries(base)) write(root, path, text);
    write(root, LEGACY_L7, "| U-A-001 | x |\n");
    commitWithOrigin(root);
    mkdirSync(join(root, dirname(PLACED_L7)), { recursive: true });
    run(root, "mv", LEGACY_L7, PLACED_L7);
    move(root);
    run(root, "add", "-A");
    run(root, "commit", "-m", "move to dev/docs");
    return root;
  }

  it("CANDIDATE-U-DSROOT-008: rejects a class change hidden in the root move", () => {
    const target = "dev/docs/design/harness/L5-detailed-design/a.md";
    const root = moveAfterBase("move-class-change", { [LEGACY_L6]: headings(17) }, (repo) => {
      mkdirSync(join(repo, dirname(target)), { recursive: true });
      run(repo, "mv", LEGACY_L6, target);
    });
    const result = checkDocSplit(root);
    expect(result.ok).toBe(false);
    const changed = result.findings.filter((item) => item.kind === "doc-split-class-changed");
    expect(changed.map((item) => [item.path, item.reason])).toEqual([
      [target, "l6-topic->layer-doc"],
    ]);
  });

  it("CANDIDATE-U-DSROOT-009: carries a same-class baseline row across the root move", () => {
    const target = "dev/docs/design/harness/L6-function-design/a.md";
    const row = { lines: 401, responsibilities: 0 };
    const root = moveAfterBase(
      "move-baseline-carry",
      { [LEGACY_L6]: lines(401), [BASELINE]: `${JSON.stringify({ [LEGACY_L6]: row })}\n` },
      (repo) => {
        mkdirSync(join(repo, dirname(target)), { recursive: true });
        run(repo, "mv", LEGACY_L6, target);
        write(repo, BASELINE, `${JSON.stringify({ [target]: row })}\n`);
      },
    );
    const result = checkDocSplit(root);
    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.messages.at(-1)).toBe("checked=2 over=0 stale=0 baseline=1");
  });
});
