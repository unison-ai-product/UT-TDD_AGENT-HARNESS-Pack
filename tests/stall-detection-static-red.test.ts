/**
 * Issue #2073 Red: 滞留の検出 (UTV4-FR-083 / UTV4-AC-099)。
 *
 * 凍結済みの L6 `stall-detection.md` と L7 `L7-stall-detection-test-design.md` の
 * `CANDIDATE-U-STALL-*` を、実装 (`src/handover/stall-detection.ts`) が無いことで Red になる
 * test にする。Red は `it.fails` で表す (実装が入ると反転して fail するので、Green の PR で
 * `it.fails` を `it` に戻す)。
 *
 * Red の理由: 実装 module が存在しないこと。最初の test (`Red reason`) が、その理由と
 * fixture の自己整合を `it.fails` ではなく通常の `it` で固定する。
 *
 * この file が扱わない oracle (理由は PR 本文):
 * - `CANDIDATE-U-STALL-019` (b): FR-082 (`roadmap next`) の Green の後に有効になる。
 * - `CANDIDATE-U-STALL-017` (a): 既定のしきい値の値そのものの固定。30 分の 2 つは仮の値
 *   (#1465) なので、本 file は 30 分の 2 つを明示的に注入し、既定値を固定しない。
 * - `CANDIDATE-U-STALL-018`、`019` (c): `loadStallInputs` と unavailable の表示の形が
 *   L6 で凍結されていない。
 */
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import {
  ago,
  comment,
  detect,
  input,
  loadStallModule,
  NOW,
  stallModulePath,
} from "./support/stall-detection-fixture.ts";
import { allKinds, PROVISIONAL } from "./support/stall-detection-scenarios.ts";
import { resolveStallInputType } from "./support/stall-detection-type-resolver.ts";

describe("Issue #2073 Red: stall detection, display and purity (FR-083)", () => {
  it.fails("CANDIDATE-U-STALL-017: reviewUnansweredMin is not an injectable input", () => {
    // (c) は型で判定する。SLA への追従は 002 の (iii)(iv) が判定する。
    const { thresholdNames } = resolveStallInputType();
    expect([...thresholdNames].sort()).toEqual([
      "headMismatchMin",
      "laneRequestMin",
      "mergeWaitMin",
      "readyNoRequestMin",
    ]);
  });

  it.fails("CANDIDATE-U-STALL-019: formatStallLines lines for all five kinds", async () => {
    const module = await loadStallModule();
    const items = module.detectStalls(allKinds(), NOW);
    const lines = module.formatStallLines(items);
    expect(lines).toHaveLength(items.length);
    expect(lines).toHaveLength(7);
    const expected = [
      ["head-mismatch", "PR #320", "lane=claude", "5m"],
      ["review-unanswered", "PR #321", "lane=codex", "70m"],
      ["merge-waiting", "PR #322", "lane=control", "35m"],
      ["lane-unanswered", "PR #323", "lane=codex", "40m"],
      ["ready-no-request", "PR #301", "lane=unassigned", "90m"],
      ["ready-no-request", "PR #305", "lane=unassigned", "90m"],
      ["ready-no-request", "PR #310", "lane=unassigned", "45m"],
    ];
    expected.forEach(([kind, subject, lane, elapsed], index) => {
      for (const part of [kind, subject, lane]) expect(lines[index]).toContain(part);
      // 経過は数値と m を 1 つの独立したトークンとして照合する (35m や 135m を 5m と取り違えない)。
      expect(lines[index]).toMatch(new RegExp(`(?<![0-9A-Za-z])${elapsed}(?![0-9A-Za-z])`));
    });
    const issue = {
      number: 50,
      state: "OPEN" as const,
      comments: [comment("lane-request: to=codex", ago(30))],
    };
    const onIssue = input({ issues: [issue], thresholds: PROVISIONAL });
    const issueLines = module.formatStallLines(module.detectStalls(onIssue, NOW));
    expect(issueLines).toHaveLength(1);
    for (const part of ["lane-unanswered", "Issue #50", "lane=codex"]) {
      expect(issueLines[0]).toContain(part);
    }
    expect(issueLines[0]).toMatch(/(?<![0-9A-Za-z])30m(?![0-9A-Za-z])/);
  });

  describe("CANDIDATE-U-STALL-020: no memory, clock or I/O", () => {
    function parseSource() {
      const path = stallModulePath();
      const text = readFileSync(path, "utf8");
      return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    }

    it.fails("(a) imports and clock reads are absent", () => {
      const source = parseSource();
      const forbidden = /(^|[/:])(fs|child_process)$|node:(fs|child_process)|memory|handover-/;
      const specifiers: string[] = [];
      const clockReads: string[] = [];
      const isDate = (node: ts.Node) => ts.isIdentifier(node) && node.text === "Date";
      const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          specifiers.push(node.moduleSpecifier.text);
        }
        if (ts.isCallExpression(node)) {
          const [first] = node.arguments;
          const dynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
          const required = ts.isIdentifier(node.expression) && node.expression.text === "require";
          if (dynamicImport || required) {
            specifiers.push(first && ts.isStringLiteralLike(first) ? first.text : "<non-literal>");
          }
          if (isDate(node.expression)) clockReads.push("Date()");
        }
        if (ts.isPropertyAccessExpression(node) && isDate(node.expression)) {
          if (node.name.text === "now") clockReads.push("Date.now");
        }
        if (ts.isElementAccessExpression(node) && isDate(node.expression)) {
          const key = node.argumentExpression;
          if (!ts.isStringLiteralLike(key) || key.text === "now") clockReads.push("Date[now]");
        }
        if (ts.isNewExpression(node) && isDate(node.expression) && !node.arguments?.length) {
          clockReads.push("new Date()");
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      expect(specifiers.filter((specifier) => forbidden.test(specifier))).toEqual([]);
      expect(specifiers).not.toContain("<non-literal>");
      expect(clockReads).toEqual([]);
    });

    it.fails("(b) the result does not depend on Date.now for any kind", async () => {
      const value = allKinds();
      const first = await detect(value);
      expect(first).toHaveLength(7);
      const spy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60 * 60 * 1000);
      try {
        expect(await detect(value)).toEqual(first);
      } finally {
        spy.mockRestore();
      }
    });

    it.fails("(c) StallInput has no memory or local-record field", () => {
      // review-dispatch の `memoryId` (依頼の識別子) は許す。それ以外の memory・handover・local は不可。
      const { allNames } = resolveStallInputType();
      expect(allNames.size).toBeGreaterThan(0);
      const offending = [...allNames].filter(
        (name) => name !== "memoryId" && /memor|handover|local/i.test(name),
      );
      expect(offending).toEqual([]);
    });
  });
});
