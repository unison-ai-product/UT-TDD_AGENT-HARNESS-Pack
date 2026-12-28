/**
 * #2876 束 A4: 実 repo を読む test の root 解決の回帰。一時 tree に旧配置と移動後の配置を作り、
 * test が使う読み方が両方で同じ件数・同じ内容を返し、旧 root だけを読む形では件数が減ることを確かめる。
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveVModelRoots } from "../src/shared/design-root.ts";
import { listDualRootFiles } from "../src/shared/dual-root-docs.ts";
import { copyDesignRootsAndResolveL6, placedRepoPath } from "./support/placed-repo-path.ts";
import { RETIRED_USAGE_ROOTS, scanRetiredUsage } from "./support/team-run-retirement.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "real-repo-placed-roots-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text, "utf8");
  }
  return root;
}

function countMd(dir: string): number {
  return readdirSync(dir, { withFileTypes: true }).reduce(
    (n, entry) =>
      n +
      (entry.isDirectory() ? countMd(join(dir, entry.name)) : entry.name.endsWith(".md") ? 1 : 0),
    0,
  );
}

describe("#2876 束 A4: 実 repo を読む test の root 解決", () => {
  it("CANDIDATE-U-RRROOT-001: template の個別 path は移動先が在ればそれを、無ければ旧配置を読む", () => {
    const legacy = tree({
      "docs/templates/vmodel/L1-requirements.md": "L1\n",
      "docs/templates/vmodel/L8-integration-test-design.md": "L8\n", // v3.1 の配置の path
    });
    const moved = tree({
      "product/parts/templates/design/L1-requirements.md": "L1\n",
      "product/parts/templates/test-design/L9-integration-test-design.md": "L8\n",
    });
    for (const legacyPath of [
      "docs/templates/vmodel/L1-requirements.md",
      "docs/templates/vmodel/L8-integration-test-design.md", // v3.1 の配置の path
    ]) {
      expect(placedRepoPath(legacy, legacyPath)).toBe(legacyPath);
      const placed = placedRepoPath(moved, legacyPath);
      expect(placed.startsWith("product/parts/templates/")).toBe(true);
      expect(readFileSync(join(moved, placed), "utf8")).toBe(
        readFileSync(join(legacy, legacyPath), "utf8"),
      );
    }
  });

  it("CANDIDATE-U-RRROOT-002: L12 受入文書は移動後 (層 dir の下) でも旧配置と同じ件数を読む", () => {
    const legacy = tree({
      "docs/test-design/harness/L12-a-acceptance-test-design.md": "a\n",
      "docs/test-design/harness/L12-b-acceptance-test-design.md": "b\n",
      "docs/test-design/harness/L7-x.md": "x\n",
    });
    const moved = tree({
      "dev/docs/test-design/harness/L12-acceptance/L12-a-acceptance-test-design.md": "a\n",
      "dev/docs/test-design/harness/L12-acceptance/L12-b-acceptance-test-design.md": "b\n",
      "dev/docs/test-design/harness/L7-unit/L7-x.md": "x\n",
      "docs/test-design/harness/L9-leftover.md": "left\n",
    });
    const l12 = (root: string) => listDualRootFiles(root, "docs/test-design", /^L12-.*\.md$/);
    expect(l12(legacy)).toHaveLength(2);
    expect(l12(moved)).toHaveLength(2);
    // 旧 root の直下だけを読む形は、移動後に 0 件へ黙って減る。
    const direct = readdirSync(join(moved, "docs/test-design/harness")).filter((name) =>
      /^L12-.*\.md$/.test(name),
    );
    expect(direct).toHaveLength(0);
  });

  it("CANDIDATE-U-RRROOT-003: doc-split の期待件数は解決した root で数え、旧 root の残りだけにならない", () => {
    const docs = {
      "L1-requirements/a.md": "a\n",
      "L6-function-design/b.md": "b\n",
    };
    const legacy = tree({
      ...Object.fromEntries(
        Object.entries(docs).map(([path, text]) => [`docs/design/harness/${path}`, text]),
      ),
      "docs/test-design/harness/L7-x.md": "x\n",
    });
    const moved = tree({
      ...Object.fromEntries(
        Object.entries(docs).map(([path, text]) => [`dev/docs/design/harness/${path}`, text]),
      ),
      "dev/docs/test-design/harness/L7-unit/L7-x.md": "x\n",
      "docs/design/harness/L10-ux/visual-design.md": "left\n", // v3.1 の番号のまま残す経過措置の path (O-08)
      "docs/test-design/harness/L9-leftover.md": "left\n",
    });
    const expected = (root: string) => {
      const { designRoot, testDesignRoot } = resolveVModelRoots(root);
      return countMd(join(root, designRoot)) + countMd(join(root, testDesignRoot));
    };
    expect(expected(legacy)).toBe(3);
    expect(expected(moved)).toBe(3);
    // 旧 root で数えると、移動後は残りの 2 件だけになる。
    expect(
      countMd(join(moved, "docs/design/harness")) +
        countMd(join(moved, "docs/test-design/harness")),
    ).toBe(2);
  });

  it("CANDIDATE-U-RRROOT-004: 退役した team run の走査は移動後の文書・skills・templates も見る", () => {
    const record = "docs/adr/team-run-retirement-record.md";
    const used = "ut-tdd team run\n";
    const legacy = tree({
      [record]: used,
      "docs/governance/x.md": used,
      "skills/s/SKILL.md": used,
      "docs/templates/prompts/p.md": used,
    });
    const moved = tree({
      [record]: used,
      "dev/docs/governance/x.md": used,
      "product/parts/skills/s/SKILL.md": used,
      "product/parts/templates/prompts/p.md": used,
    });
    expect(scanRetiredUsage(legacy, [record]).violations).toHaveLength(3);
    expect(scanRetiredUsage(moved, [record]).violations).toHaveLength(3);
    // 旧配置の root だけを読むと、移動後は何も見つけない。
    expect(scanRetiredUsage(moved, [record], ["docs", "skills"]).violations).toEqual([]);
    expect(RETIRED_USAGE_ROOTS).toContain("docs");
    expect(RETIRED_USAGE_ROOTS).toContain("skills");
  });

  it("CANDIDATE-U-RRROOT-005: impl-plan-trace の mutation fixture は移動後の配置でも L6 文書を写して解決する", () => {
    const moved = tree({
      "dev/docs/design/harness/L6-function-design/module-drift.md": "m\n",
      "docs/design/harness/L10-ux/visual-design.md": "left\n", // v3.1 の番号のまま残す経過措置の path (O-08)
    });
    const legacy = tree({ "docs/design/harness/L6-function-design/module-drift.md": "m\n" });
    for (const from of [moved, legacy]) {
      const to = tree({});
      const resolved = copyDesignRootsAndResolveL6(from, to, "module-drift.md");
      expect(existsSync(resolved)).toBe(true);
      expect(readFileSync(resolved, "utf8")).toBe("m\n");
    }
    // 旧 path の固定の存在確認は、移動後の配置では失敗する。
    const to = tree({});
    copyDesignRootsAndResolveL6(moved, to, "module-drift.md");
    expect(existsSync(join(to, "docs/design/harness/L6-function-design/module-drift.md"))).toBe(
      false,
    );
  });
});
