import { describe, expect, it } from "vitest";
import type { findOldLayerVocabulary } from "../src/lint/ac082-vocabulary.ts";
import { lrgOk } from "./support/layer-registry-fixture.ts";
import { importRepoModule } from "./support/repo-layout.ts";

/*
 * AC-082 (a) の旧語の検査: 一致の境界と許容 (Issue #2419)。
 * 契約: dev/docs/design/harness/L6-function-design/old-vocabulary-boundary.md §2.3・§2.4
 * oracle: dev/docs/test-design/harness/L7-unit/L7-old-vocabulary-boundary-test-design.md
 *         (CANDIDATE-U-TPREG-021〜025、CANDIDATE-U-TPREG-030・031)
 * 旧語を持つ刺激の行には、同じ行の comment で v3.1 の語であることを書く (L6 §2.4 の 1)。
 */

type Find = typeof findOldLayerVocabulary;
type Input = Parameters<Find>[0];
type Success = Extract<ReturnType<Find>, { ok: true }>;

const CONCEPT = "dev/docs/governance/ut-tdd-agent-harness-concept_v3.1.md";
const REQUIREMENTS = "dev/docs/governance/ut-tdd-agent-harness-requirements_v1.2.md";
const NOTE = "本書の層名と層番号は v3.1 のもの。v4 は層の registry を見る";
const PAIRED_L8 = "L8 結合"; // v3.1 の語
const PAIRED_L9 = "L9 総合テスト"; // v3.1 の語
const SYSTEM_TEST = "総合テスト"; // v3.1 の語
const UX_POLISH = "UX 磨き"; // v3.1 の語
const REVIEW = "総合レビュー"; // v3.1 の語
const UX_ROW = { path: "docs/design/harness/L10-ux/" }; // v3.1 の番号のまま残す経過措置の path (O-08)

async function check(files: Input["files"], extra: Partial<Input> = {}): Promise<Success> {
  const { findOldLayerVocabulary: find } = await importRepoModule<{ findOldLayerVocabulary: Find }>(
    "src/lint/ac082-vocabulary.ts",
  );
  const result = find({ registry: lrgOk().registry, files, ...extra });
  if (!result.ok) throw new Error(`Expected success: ${result.detail.join(", ")}`);
  return result;
}

const lines = (path: string, rows: readonly string[]): Input["files"] => [
  { path, text: rows.join("\n") },
];
const brief = (result: Success) =>
  result.violations.map(({ line, layer, term, kind }) => [line, layer, term, kind]);

describe("issue #2419 AC-082 old vocabulary boundary (OVB r4/r5/r6)", () => {
  it("U-TPREG-016: 別の token の後にある後置の組も、刺激の位置で 1 件だけ数える", async () => {
    const row = "L3 と 総合テスト (L9)"; // v3.1 の語
    const result = await check(lines("dev/docs/x.md", [row]));
    expect(brief(result)).toEqual([[1, "L9", SYSTEM_TEST, "paired"]]);
    expect(result.violations[0]?.column).toBe(row.indexOf(SYSTEM_TEST) + 1);
  });

  it("U-TPREG-017: 閉じ括弧は区切りに入らず、v4 の名前と番号の列挙を違反にしない", async () => {
    const result = await check(
      lines("dev/docs/y.md", [
        "結合テスト(L9)・システムテスト(L10)・UX 検証(L11)・受入(L12)",
        "結合テスト (L9) システムテスト (L10)",
        "システムテスト（L10） UX 検証（L11）",
      ]),
    );
    expect(brief(result)).toEqual([]);
  });

  it("CANDIDATE-U-TPREG-021: L7 の組の語は層の名前の位置だけで当てる", async () => {
    const hit = await check(
      lines("dev/docs/l7.md", [
        "| G7 | L7 実装 |", // v3.1 の語
        "# 谷: L7 実装スプリント", // v3.1 の語
        "**L7 (実装)**", // v3.1 の語
        "→ L7 実装 / 次", // v3.1 の語
        "L7-implementation", // v3.1 の語
        "実装 (L7)", // v3.1 の語
        "1. 実装 (L7)", // v3.1 の語
        "L7 implementation SPRINT", // v3.1 の語
      ]),
    );
    expect(brief(hit)).toEqual([
      [1, "L7", "実装", "paired"],
      [2, "L7", "実装", "paired"],
      [3, "L7", "実装", "paired"],
      [4, "L7", "実装", "paired"],
      [5, "L7", "implementation", "paired"],
      [6, "L7", "実装", "paired"],
      [7, "L7", "実装", "paired"],
      [8, "L7", "implementation", "paired"],
    ]);
    expect(hit.violations[0]?.column).toBe(11);

    const prose = await check(
      lines("dev/docs/l7.md", [
        "L7 実装済み",
        "L7 実装時に",
        "L7 実装前",
        "L7 実装着手",
        "L7 実装の負担",
        "L7 implementation entry",
        "src/web 実装 (L7、PLAN-L7-141)",
      ]),
    );
    expect(prose.violations).toEqual([]);
    expect(prose.allowed).toEqual({
      v31: 0,
      allowed_file: 0,
      source_name: 0,
      transitional_path: 0,
      consumer_path: 0,
      duplicate_exclusion: [],
    });

    const otherLayer = await check(lines("dev/docs/l7.md", ["L8 結合済み"])); // v3.1 の語
    expect(brief(otherLayer)).toEqual([[1, "L8", "結合", "paired"]]);
  });

  it("CANDIDATE-U-TPREG-022: 経過措置の行の path の文字列だけを照合から外す", async () => {
    const extra = { transitional: [UX_ROW] };
    const at = (row: string) => check(lines("dev/docs/p.md", [row]), extra);

    const quoted = await at(`\`${UX_ROW.path}visual-design.md\` を参照`);
    expect(quoted.violations).toEqual([]);
    expect(quoted.allowed.transitional_path).toBe(1);

    const mixed = await at(`${UX_ROW.path}visual-design.md と L10 UX 磨き`); // v3.1 の語
    expect(brief(mixed)).toEqual([[1, "L10", UX_POLISH, "paired"]]);
    expect(mixed.violations[0]?.column).toBe(`${UX_ROW.path}visual-design.md と L10 `.length + 1);
    expect(mixed.allowed.transitional_path).toBe(1);

    const near = await at("docs/design/harness/L10-ux-x/a.md"); // v3.1 の番号の path
    expect(brief(near)).toEqual([[1, "L10", "UX", "paired"]]);
    expect(near.allowed.transitional_path).toBe(0);

    const from = await at("docs/test-design/harness/L8-integration-test-design.md"); // v3.1 の配置の path
    expect(brief(from)).toEqual([[1, "L8", "integration", "paired"]]);
    expect(from.allowed.transitional_path).toBe(0);

    const nested = await at(`dev/${UX_ROW.path}visual-design.md`);
    expect(brief(nested)).toEqual([[1, "L10", "UX", "paired"]]);
    expect(nested.allowed.transitional_path).toBe(0);
  });

  it("CANDIDATE-U-TPREG-023: 過去の記録の場所は recordCount だけに数える", async () => {
    const at = (paths: readonly string[]) => paths.map((path) => ({ path, text: PAIRED_L8 }));
    const records = await check(
      at([
        "dev/docs/handover/h.md",
        "dev/docs/migration/m.md",
        "dev/docs/research/r.md",
        "dev/docs/improvement-backlog.md",
        "dev/docs/governance/candidates/v4-decision-ledger.json",
      ]),
    );
    expect(records.violations).toEqual([]);
    expect(records.recordCount).toBe(5);
    expect(records.srcCount).toBe(0);

    const before = await check(at(["docs/handover/h2.md"]), {
      transitional: [{ path: "docs/handover/" }],
    });
    expect(before.violations).toEqual([]);
    expect(before.recordCount).toBe(1);

    const near = [
      "dev/docs/governance/candidates/v4-decision-ledger.md",
      "dev/docs/handover-x/a.md",
      "dev/docs/improvement-backlog-2.md",
    ];
    const rejected = await check(at(near));
    expect(rejected.violations.map(({ path }) => path)).toEqual(near);
    expect(rejected.recordCount).toBe(0);
  });

  it("CANDIDATE-U-TPREG-024: 移植元の名前の範囲の中の単独の語だけを許容する", async () => {
    const at = (row: string) => check(lines("dev/docs/z.md", [row]));
    const allowed = [
      "| ZIP-DOC-008 | 総合テスト設計書 | merge |", // v3.1 の語
      '  - zip_entry: "vmodel-docgen-clean/templates/08_総合テスト設計書.yaml"', // v3.1 の語
      "### 移植元: ZIP-DOC-008 総合テスト設計", // v3.1 の語
      "| a | ZIP-DOC-008 総合テスト設計書 |", // v3.1 の語
      "  zip_entry: 08_総合テスト設計書.yaml", // v3.1 の語
    ];
    for (const row of allowed) {
      const result = await at(row);
      expect(result.violations, row).toEqual([]);
      expect(result.allowed.source_name, row).toBe(1);
    }

    // 番号との組は、名前の範囲の中でも許容にしない。
    const paired = [
      "ZIP-DOC-008 L9 総合テスト", // v3.1 の語
      'zip_entry: "L9_総合テスト.yaml"', // v3.1 の語
    ];
    for (const row of paired) {
      const result = await at(row);
      expect(brief(result), row).toEqual([[1, "L9", SYSTEM_TEST, "paired"]]);
      expect(result.allowed.source_name, row).toBe(0);
    }

    // 名前の範囲を作らない書き方 (印なし、空白 2 つ、`` ` `` で囲んだ ID、左隣のセル)。
    const unnamed = [
      "08_総合テスト設計書", // v3.1 の語
      "ZIP-DOC-008  総合テスト設計", // v3.1 の語
      "| `ZIP-DOC-008` | 総合テスト設計 |", // v3.1 の語
      "| 総合テスト設計 | ZIP-DOC-008 |", // v3.1 の語
    ];
    for (const row of unnamed) {
      const result = await at(row);
      expect(brief(result), row).toEqual([[1, undefined, SYSTEM_TEST, "standalone"]]);
      expect(result.allowed.source_name, row).toBe(0);
    }

    // 同じ行の範囲の外の当たりは違反のまま残る。
    const mixed = [
      "| ZIP-DOC-008 | 総合テスト設計書 | 総合レビューを必須とする |", // v3.1 の語
      "### 移植元: ZIP-DOC-008 総合テスト設計 と 総合レビュー", // v3.1 の語
      '  - zip_entry: "x/08_総合テスト設計書.yaml" # 総合レビュー', // v3.1 の語
    ];
    for (const row of mixed) {
      const result = await at(row);
      expect(brief(result), row).toEqual([[1, undefined, REVIEW, "standalone"]]);
      expect(result.violations[0]?.column, row).toBe(row.indexOf(REVIEW) + 1);
      expect(result.allowed.source_name, row).toBe(1);
    }
  });

  it("CANDIDATE-U-TPREG-025: 冒頭の注記が無い許容 file は違反に戻し、headerMissing に出す", async () => {
    const body = `${PAIRED_L9}\n${PAIRED_L9}`;
    for (const path of [REQUIREMENTS, CONCEPT]) {
      const noted = await check([{ path, text: `# 書名\n\n${NOTE}\n\n## 1. 本文\n${body}` }]);
      expect(noted.violations).toEqual([]);
      expect(noted.allowed.allowed_file).toBe(2);
      expect(noted.allowedByFile[path]).toBe(2);
      expect(noted.headerMissing).toEqual([]);

      const rejected = [
        `# 書名\n\n## 1. 本文\n${body}`,
        `# 書名\n\n## 1. 本文\n${NOTE}\n${body}`,
        `# 書名\n\n${NOTE}\n${body}`,
      ];
      for (const text of rejected) {
        const missing = await check([{ path, text }]);
        expect(missing.violations).toHaveLength(2);
        expect(missing.headerMissing).toEqual([path]);
        expect(missing.allowed.allowed_file).toBe(0);
        expect(missing.allowedByFile[path]).toBe(0);
      }
    }

    // 注記が無い file では、行の引用があっても許容しない (その file の当たりをすべて違反にする)。
    const cited = await check([{ path: CONCEPT, text: `# 書名\n## 1\nv3.1 の ${PAIRED_L9}` }]);
    expect(cited.violations).toHaveLength(1);
    expect(cited.allowed.v31).toBe(0);

    const notRequired = "dev/docs/governance/candidates/ut-tdd-concept-v4-requirements.md";
    const plain = await check([{ path: notRequired, text: PAIRED_L9 }]);
    expect(plain.violations).toEqual([]);
    expect(plain.headerMissing).toEqual([]);

    const near = "dev/docs/governance/ut-tdd-agent-harness-requirements_v1.3.md";
    const other = await check([{ path: near, text: `${NOTE}\n\n## 1\n${PAIRED_L9}` }]);
    expect(other.violations.map(({ path }) => path)).toEqual([near]);
  });

  it("CANDIDATE-U-TPREG-025: glob・dir・空の撤去条件の登録を vocabulary_invalid にする", async () => {
    const { findOldLayerVocabulary: find } = await importRepoModule<{
      findOldLayerVocabulary: Find;
    }>("src/lint/ac082-vocabulary.ts");
    const row = {
      path: "dev/docs/b.md",
      reason: "fixture",
      ownerIssue: 2419,
      retirementCondition: "なし",
      requiresHeaderNote: false,
    };
    for (const bad of [
      { ...row, path: "dev/docs/governance/*.md" },
      { ...row, path: "dev/docs/governance/" },
      { ...row, retirementCondition: "" },
    ]) {
      const result = find({ registry: lrgOk().registry, files: [], allowedFiles: [bad] });
      expect(result).toMatchObject({ ok: false, code: "vocabulary_invalid" });
      expect("violations" in result).toBe(false);
    }
  });

  it("CANDIDATE-U-TPREG-030: limits test-file citations to one line and allowances to exact paths", async () => {
    const cited = await check(
      lines("dev/tests/a.test.ts", [
        'const a = "L8-integration-test-design.md"; // v3.1 の配置の path',
        'const b = "L8-integration-test-design.md";', // v3.1 の配置の path (刺激は引用の無い行)
        "// v3.1 の配置の path",
        'const c = "L9-system-test-design.md";', // v3.1 の配置の path (刺激は引用の無い行)
      ]),
    );
    expect(cited.allowed.v31).toBe(1);
    expect(brief(cited)).toEqual([
      [2, "L8", "integration", "paired"],
      [4, "L9", "system", "paired"],
    ]);

    const self = "dev/tests/ac082-vocabulary-red.test.ts";
    const allowed = await check([{ path: self, text: PAIRED_L8 }]);
    expect(allowed.violations).toEqual([]);
    expect(allowed.allowed.allowed_file).toBe(1);
    expect(allowed.allowedByFile[self]).toBe(1);

    const near = [
      "dev/tests/ac082-vocabulary-red-2.test.ts",
      "dev/tests/fixtures/layer-gate-transition-consumer/docs/test-design/L8-integration-test-design.md", // v3.1 の配置の path
    ];
    const rejected = await check(near.map((path) => ({ path, text: PAIRED_L8 })));
    expect(rejected.violations.map(({ path }) => path)).toEqual(near);
  });

  it("CANDIDATE-U-TPREG-031: allows only the consumer path cells of the document catalog", async () => {
    const catalog = "dev/docs/governance/vmodel-document-catalog.md";
    const head = ["| `doc_type_id` | `layer` | `authoring_source_path` |", "|---|---|---|"];
    const l8 = "`docs/test-design/harness/L8-integration-test-design.md`"; // v3.1 の番号で届く名前
    const l9 = "`docs/test-design/harness/L9-system-test-design.md`"; // v3.1 の番号で届く名前
    const l10 = "`docs/test-design/harness/L10-ux-validation-test-design.md`"; // v3.1 の番号で届く名前
    const rows = [l8, l9, l10].map((value) => `| \`DOC-X\` | \`L8\` | ${value} |`);

    const allowed = await check(lines(catalog, [...head, ...rows]));
    expect(allowed.violations).toEqual([]);
    expect(allowed.allowed.consumer_path).toBe(3);
    expect(allowed.allowed.allowed_file).toBe(0);

    const otherCell = await check(lines(catalog, [...head, `| ${PAIRED_L8} | \`L8\` | ${l8} |`]));
    expect(otherCell.violations.map(({ line, column }) => [line, column])).toEqual([[3, 6]]);
    expect(otherCell.allowed.consumer_path).toBe(1);

    const rejected: [string, string[], number][] = [
      [catalog, [...head, `| \`DOC-X\` | \`L8\` | ${l8} ${PAIRED_L8} |`], 2],
      [catalog, [...head, `| \`DOC-X\` | ${l8} | \`docs/x.md\` |`], 1],
      [catalog, [...head, "", PAIRED_L8], 1],
      [catalog, [head[0] as string, ...rows], 3],
      [catalog, [head[0] as string, "|---|", ...rows], 3],
      [catalog, [head[0] as string, "|---|---|", ...rows], 3],
      ["dev/docs/governance/vmodel-document-catalog-2.md", [...head, ...rows], 3],
    ];
    for (const [path, text, count] of rejected) {
      const result = await check(lines(path, text));
      expect(result.violations, text.join("\n")).toHaveLength(count);
      expect(result.allowed.consumer_path, text.join("\n")).toBe(0);
    }
  });
});
