import { describe, expect, it } from "vitest";
import { checkIssueRefs, type IssueRefConfig } from "../src/lint/forward-compat-issue-refs.ts";

/**
 * Issue #2319 / AC-111 (c): `#N` だけの Issue 参照 lint のテスト。
 * oracle は dev/docs/test-design/harness/L7-unit/L7-forward-compat-reservation-test-design.md の
 * CANDIDATE-U-FCR-010〜014 に従う (Red は it.fails で先に入れ、Green で it に戻した)。
 * test は弱めていない。合成の値だけを使う。
 */

const DOC = "dev/docs/design/harness/L6-function-design/a.md";
const config = (
  grandfathered: string[] = [],
  previousGrandfathered: string[] | null = null,
): IssueRefConfig => ({ grandfathered, previousGrandfathered });

describe("forward-compat issue-ref lint (AC-111 c)", () => {
  it("CANDIDATE-U-FCR-010: owner/repo#N の形だけの文書は finding なし", () => {
    const docs = [{ path: DOC, text: "see owner/repo#2319 and [x](#section)\n" }];
    expect(checkIssueRefs({ docs, config: config() })).toEqual([]);
  });

  it("CANDIDATE-U-FCR-011: #N だけは title の併記があっても拒否する (行番号つき)", () => {
    const docs = [{ path: DOC, text: "#2319 を参照\nsee #12 (title)\n" }];
    expect(checkIssueRefs({ docs, config: config() })).toEqual([
      { rule: "issue-ref-bare", subject: DOC, line: 1 },
      { rule: "issue-ref-bare", subject: DOC, line: 2 },
    ]);
  });

  it("CANDIDATE-U-FCR-012: code・URL・anchor・色コード・#12a の中の # は数えない", () => {
    const text = [
      "```",
      "#2319 in fenced code",
      "```",
      "inline `#2319` code",
      "url https://example.invalid/pull/2319#2 here",
      "anchor [x](#section) and color #ffffff and #12a",
      "PLAN-L7-# and ADR-# are other systems",
      "",
    ].join("\n");
    expect(checkIssueRefs({ docs: [{ path: DOC, text }], config: config() })).toEqual([]);
  });

  it("CANDIDATE-U-FCR-013: 猶予の一覧の文書は bare を見逃し、新規文書は拒否する", () => {
    const old = "dev/docs/design/harness/L6-function-design/old.md";
    const docs = [
      { path: old, text: "legacy #2319\n" },
      { path: DOC, text: "new #2319\n" },
    ];
    expect(checkIssueRefs({ docs, config: config([old]) })).toEqual([
      { rule: "issue-ref-bare", subject: DOC, line: 1 },
    ]);
  });

  it("CANDIDATE-U-FCR-014: 猶予から #N が消えた文書は stale、一覧への追加は拒否する", () => {
    const old = "dev/docs/design/harness/L6-function-design/old.md";
    const cleaned = [{ path: old, text: "owner/repo#2319 only\n" }];
    expect(checkIssueRefs({ docs: cleaned, config: config([old], [old]) })).toEqual([
      { rule: "issue-ref-baseline-stale", subject: old, line: 0 },
    ]);
    const added = [{ path: DOC, text: "legacy #2319\n" }];
    expect(checkIssueRefs({ docs: added, config: config([DOC], [old]) })).toEqual([
      { rule: "issue-ref-baseline-grew", subject: DOC, line: 0 },
    ]);
  });

  describe("review r1 FLAG の是正 (L6 §6 の数えない場所と anchor)", () => {
    const refs = (text: string) =>
      checkIssueRefs({ docs: [{ path: DOC, text }], config: config() });
    const bare = (line: number) => ({ rule: "issue-ref-bare", subject: DOC, line });

    it("CANDIDATE-U-FCR-012: 数字だけの 6 桁・8 桁の色コードは数えない", () => {
      expect(refs("color: #123456;\nbg #00112233 here\n")).toEqual([]);
    });

    it("CANDIDATE-U-FCR-012: 色値の隣の6桁・8桁 Issue 参照は文脈で個別に数える", () => {
      expect(refs("color: #123456; see #12345678 and issue #123456, color: #123456;\n")).toEqual([
        bare(1),
        bare(1),
      ]);
    });

    it("CANDIDATE-U-FCR-012: 色値の後にセミコロンがない6桁・8桁参照も数える", () => {
      expect(
        refs("color: #123456 see #12345678 and issue #123456, color: red, see #123456\n"),
      ).toEqual([bare(1), bare(1), bare(1)]);
    });

    it("CANDIDATE-U-FCR-012: border・fill・色コードラベルの6桁値は色として扱う", () => {
      expect(refs("border: 1px solid #123456;\nfill: #123456;\n色コード #123456\n")).toEqual([]);
    });

    it("CANDIDATE-U-FCR-012: fence は同じ文字・同じ以上の長さで閉じる (4 個の中の 3 個では閉じない)", () => {
      const text = ["````", "```", "#2319", "```", "````", "#2320", ""].join("\n");
      expect(refs(text)).toEqual([bare(6)]);
    });

    it("CANDIDATE-U-FCR-012: 種類の違う fence は閉じず、~~~ の中の ``` も閉じない", () => {
      const text = ["~~~", "```", "#2319", "```", "~~~", "#2320", ""].join("\n");
      expect(refs(text)).toEqual([bare(6)]);
    });

    it("CANDIDATE-U-FCR-011: 括弧だけで囲んだ (#N) は拒否し、link 先の ](...#N) は数えない", () => {
      expect(refs("See (#2319) for details.\n")).toEqual([bare(1)]);
      expect(refs("[x](other.md#2319) and [y](#2319)\n")).toEqual([]);
    });

    it("CANDIDATE-U-FCR-012: 複数 backtick の inline code の中の # は数えない", () => {
      expect(refs("a ``x ` #2319`` b\n")).toEqual([]);
    });
  });
});
