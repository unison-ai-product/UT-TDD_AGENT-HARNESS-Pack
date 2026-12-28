import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildRepoCatalog } from "../src/cli/roadmap.ts";
import { checkPairRetirement } from "../src/gate/pair-retirement.ts";
import { loadDeferLedger, loadTraceKeyedArtifacts } from "../src/lint/descent-obligation.ts";
import { checkDesignDocOwners } from "../src/lint/design-doc-owner.ts";
import { loadDesignDocOwnerDocs } from "../src/lint/design-doc-owner-inputs.ts";
import { analyzeDesignLanguage, loadDesignLanguageDocs } from "../src/lint/design-language.ts";
import { loadImplPlanTraceInput } from "../src/lint/impl-plan-trace.ts";
import { collectDeclarationSitesUnder } from "../src/lint/oracle-declaration-table.ts";
import { checkPlacementAt, loadPlacementFiles } from "../src/lint/record-placement-inputs.ts";
import { placedDocId } from "../src/shared/dual-root-docs.ts";
import { logicalName } from "../src/shared/logical-scan.ts";
import {
  createPairRetirementGitFixture,
  designDoc,
  testDesignDoc,
} from "./support/pair-retirement-fixture.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// #2876 束 A2: 木全体を再帰で読む loader が、#2237 の移動後 (dev/docs/...) も旧配置と同じ件数を読む。
// 旧 root には経過措置の文書が残るので、existsSync(旧 root) は真のまま。旧 root だけを読むと件数が黙って減る。

const WIDGET_DESIGN = [
  "---",
  "owner: alice",
  "---",
  "# 部品の設計",
  "",
  "FR-L1-01 を満たす。実装は src/widget.ts。",
  "explicit_l7_defer FR-L1-02 waiting_layer: L7",
  "",
  "receipt_id: rv-1",
  "",
  "This sentence describes the widget behaviour entirely in plain English words.",
  "",
].join("\n");
const VISUAL_DESIGN = [
  "---",
  "owner: bob",
  "---",
  "# 画面",
  "",
  "FR-L1-03。src/visual.ts。",
  "",
].join("\n");
const WIDGET_TEST_DESIGN = [
  "# 部品のテスト設計",
  "",
  "| ID | 内容 |",
  "| --- | --- |",
  "| U-DRWFIX-001 | FR-L1-01 の部品を確かめる |",
  "",
  "receipt_id: rv-1",
  "",
].join("\n");
const ROUTING_TEST_DESIGN = [
  "# 経過措置",
  "",
  "| ID | 内容 |",
  "| --- | --- |",
  "| U-DRWFIX-002 | 経路を確かめる |",
  "",
].join("\n");

const UX_LEFTOVER = "docs/design/harness/L10-ux/visual-design.md"; // v3.1 の番号のまま残す経過措置の path (O-08)
const ROUTING_LEFTOVER = "docs/test-design/harness/proposal-document-coverage-routing.md";

/** 移動前の配置 (旧 root だけ)。 */
const BEFORE: Record<string, string> = {
  "package.json": "{}\n",
  "docs/adr/ADR-001-x.md": "# 決定\n",
  "dev/docs/governance/README.md": "# 運用\n",
  "dev/docs/design/harness/L6-function-design/widget.md": WIDGET_DESIGN,
  [UX_LEFTOVER]: VISUAL_DESIGN,
  "docs/test-design/harness/L7-widget-test-design.md": WIDGET_TEST_DESIGN,
  [ROUTING_LEFTOVER]: ROUTING_TEST_DESIGN,
};

/** 移動後の配置。visual-design.md と test-design の経過措置は旧 root に残る。 */
const AFTER: Record<string, string> = {
  "package.json": "{}\n",
  "docs/adr/ADR-001-x.md": "# 決定\n",
  "dev/docs/governance/README.md": "# 運用\n",
  "dev/docs/design/harness/L6-function-design/widget.md": WIDGET_DESIGN,
  [UX_LEFTOVER]: VISUAL_DESIGN,
  "dev/docs/test-design/harness/L7-unit/L7-widget-test-design.md": WIDGET_TEST_DESIGN,
  [ROUTING_LEFTOVER]: ROUTING_TEST_DESIGN,
};

function withTree<T>(files: Record<string, string>, run: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-dualroot-walk-"));
  try {
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), body, "utf8");
    }
    return run(root);
  } finally {
    removeTestTree(root);
  }
}

/** 移動の前後で同じ値を読み、空でないことを確かめる。 */
function expectSameBeforeAndAfter<T>(read: (root: string) => T[]): void {
  const before = withTree(BEFORE, read);
  const after = withTree(AFTER, read);
  expect(before.length).toBeGreaterThan(0);
  expect(after).toEqual(before);
}

const sorted = (values: Iterable<string>): string[] => [...values].sort();

describe("#2876 A2 dual-root walk", () => {
  it("CANDIDATE-U-DRWALK-001 descent-obligation の trace key と defer ledger を移動後も同じ件数読む", () => {
    expectSameBeforeAndAfter((root) =>
      sorted(loadTraceKeyedArtifacts(root).map((a) => `${a.traceKey}:${placedDocId(a.path)}`)),
    );
    expectSameBeforeAndAfter((root) =>
      sorted(loadDeferLedger(root).map((d) => `${d.traceKey}:${d.waitingLayer}`)),
    );
  });

  it("CANDIDATE-U-DRWALK-002 impl-plan-trace は移動後の design から src の trace を読む", () => {
    expectSameBeforeAndAfter((root) => sorted(loadImplPlanTraceInput(root).tracedPaths));
  });

  it("CANDIDATE-U-DRWALK-003 oracle の宣言表と roadmap の catalog を移動後も同じ ID で読む", () => {
    expectSameBeforeAndAfter((root) =>
      sorted(collectDeclarationSitesUnder(root, "test-design").map((s) => s.id)),
    );
    expectSameBeforeAndAfter((root) => sorted(buildRepoCatalog(root, []).oracleIds));
  });

  it("CANDIDATE-U-DRWALK-004 design-doc-owner・record-placement・design-language は移動後も同じ文書を読み、同じ違反を検出する", () => {
    expectSameBeforeAndAfter((root) =>
      sorted(loadDesignDocOwnerDocs(root).map((d) => placedDocId(d.path))),
    );
    expectSameBeforeAndAfter((root) =>
      sorted(loadPlacementFiles(root).files.map((f) => placedDocId(f.path))),
    );
    expectSameBeforeAndAfter((root) =>
      sorted(loadDesignLanguageDocs(root).map((d) => placedDocId(d.path))),
    );
    // 列挙だけでなく、後段の分類 (path の正規表現など) を通った違反の検出まで同じであること。
    const owner = { grandfathered: [], previousGrandfathered: [], baseTreeDocs: [] };
    expectSameBeforeAndAfter((root) =>
      sorted(
        checkDesignDocOwners({ docs: loadDesignDocOwnerDocs(root), config: owner }).findings.map(
          (f) => `${f.code}:${placedDocId(f.path)}`,
        ),
      ),
    );
    expectSameBeforeAndAfter((root) =>
      sorted(checkPlacementAt(root).map((f) => `${f.rule}:${placedDocId(f.path)}:${f.line}`)),
    );
    expectSameBeforeAndAfter((root) =>
      sorted(
        analyzeDesignLanguage(loadDesignLanguageDocs(root)).violations.map(
          (v) => `${v.reason}:${placedDocId(v.path)}:${v.line}`,
        ),
      ),
    );
  });

  it("CANDIDATE-U-DRWALK-005 design-doc-owner の猶予一覧は旧配置の path のまま移動後の文書に当たる", () => {
    const oldPath = logicalName("dev/docs/design/harness/L6-function-design/widget.md");
    const result = checkDesignDocOwners({
      docs: [{ path: `dev/${oldPath}`, text: "# owner 無し\n" }],
      config: { grandfathered: [oldPath], previousGrandfathered: [oldPath], baseTreeDocs: [] },
    });
    expect(result).toEqual({ ok: true, findings: [] });
  });

  it("CANDIDATE-U-DRWALK-006 pair-retirement は移動後の tree で失われた pair を検出する", () => {
    const testDesign = "dev/docs/test-design/harness/L7-unit/pair.md";
    const design = "dev/docs/design/harness/L3-functional/a.md";
    const base = {
      [UX_LEFTOVER]: VISUAL_DESIGN,
      [design]: designDoc("L3", testDesign),
      [testDesign]: testDesignDoc("dev/docs/design/harness/"),
    };
    const fixture = createPairRetirementGitFixture(base, { ...base, [design]: undefined });
    try {
      const result = checkPairRetirement(fixture.root, fixture.baseCommit, fixture.headCommit);
      expect(result.ok).toBe(false);
      expect(result.messages.join("\n")).toContain("undeclared lost pair");
    } finally {
      fixture.cleanup();
    }
  });
});
