import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  loadRecordSchemaModule,
  makeRecord,
  makeRegistry,
  readRecordSchemaSource,
  requireRecordSchemaModule,
} from "./support/record-schema-compat-fixture.ts";

const forbiddenModules = new Set(["node:fs", "node:fs/promises", "node:os", "node:child_process"]);
const forbiddenNames = new Set(["Date", "localeCompare"]);
const forbiddenAccesses = new Set([
  "process.env",
  "process.cwd",
  "Math.random",
  "crypto.randomUUID",
]);

function impurityReferences(source: string): string[] {
  const tree = ts.createSourceFile("schema-compat.ts", source, ts.ScriptTarget.Latest, true);
  const found = new Set<string>();
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier;
      if (specifier && ts.isStringLiteralLike(specifier) && forbiddenModules.has(specifier.text)) {
        found.add(specifier.text);
      }
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [specifier] = node.arguments;
      if (specifier && ts.isStringLiteralLike(specifier) && forbiddenModules.has(specifier.text)) {
        found.add(specifier.text);
      }
    }
    if (ts.isIdentifier(node) && forbiddenNames.has(node.text)) {
      found.add(node.text);
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      const path = `${node.expression.text}.${node.name.text}`;
      if (forbiddenAccesses.has(path)) found.add(path);
    }
    if (
      ts.isElementAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      ts.isStringLiteralLike(node.argumentExpression)
    ) {
      const path = `${node.expression.text}.${node.argumentExpression.text}`;
      if (forbiddenAccesses.has(path)) found.add(path);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return [...found].sort();
}

describe("record schema compatibility source boundary", () => {
  it("the compatibility implementation is available in the execution snapshot", async () => {
    expect(await loadRecordSchemaModule()).not.toBeNull();
    expect(makeRegistry().families).toHaveLength(2);
    expect(makeRecord(1)).toHaveProperty("schema_revision", 1);
  });

  it("source inspection detects forbidden dependencies and ignores comments", () => {
    const source = [
      'import "node:fs/promises";',
      'process["cwd"]();',
      "process.env.KEEP;",
      "new Date();",
      "Math.random();",
      "crypto.randomUUID();",
      '"a".localeCompare("b");',
    ].join("\n");
    expect(impurityReferences(source)).toEqual([
      "Date",
      "Math.random",
      "crypto.randomUUID",
      "localeCompare",
      "node:fs/promises",
      "process.cwd",
      "process.env",
    ]);
    expect(impurityReferences("// Date; process.env; import 'node:fs';")).toEqual([]);
  });

  describe("U-RECSCHEMA-023", () => {
    it("compatibility decisions use pure inputs", async () => {
      await requireRecordSchemaModule();
      expect(impurityReferences(readRecordSchemaSource())).toEqual([]);
    });
  });
});
