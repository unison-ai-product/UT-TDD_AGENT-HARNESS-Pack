import { createRequire } from "node:module";
import type * as TypeScript from "typescript";
import {
  type Candidate,
  type CandidateIndex,
  mapMovedPath,
  resolveRelativeCandidate,
} from "./reference-candidates.ts";
import type { MoveEntry } from "./reference-scan.ts";

const requireFromModule = createRequire(import.meta.url);

interface SpecifierLiteral {
  literal: TypeScript.StringLiteral;
  viLifecycle: boolean;
}

const VI_LIFECYCLE_METHODS = new Set(["mock", "doMock", "unmock", "doUnmock"]);

/** Relative module specifier literal of an import/export/import()/require()/vi lifecycle node. */
export function relativeSpecifierLiteral(
  ts: typeof TypeScript,
  node: TypeScript.Node,
): SpecifierLiteral | undefined {
  let literal: TypeScript.Node | undefined;
  let viLifecycle = false;
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) literal = node.moduleSpecifier;
  else if (ts.isExternalModuleReference(node)) literal = node.expression;
  else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
    literal = node.argument.literal;
  else if (ts.isCallExpression(node)) {
    const callee = node.expression;
    const dynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
    const requireCall = ts.isIdentifier(callee) && callee.text === "require";
    viLifecycle =
      ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      callee.expression.text === "vi" &&
      VI_LIFECYCLE_METHODS.has(callee.name.text);
    // The AST identifies the first argument; comments after its literal are valid trivia.
    if (dynamicImport || requireCall || viLifecycle) literal = node.arguments[0];
  }
  if (!literal || !ts.isStringLiteral(literal)) return undefined;
  return literal.text.startsWith("./") || literal.text.startsWith("../")
    ? { literal, viLifecycle }
    : undefined;
}

function literalCandidate(input: {
  specifier: SpecifierLiteral;
  ast: TypeScript.SourceFile;
  text: string;
  file: string;
  index: CandidateIndex;
  sourceMoved: boolean;
}): Candidate | undefined {
  const { specifier, ast, text, file, index, sourceMoved } = input;
  const { literal, viLifecycle } = specifier;
  const specStart = literal.getStart(ast) + 1;
  const specEnd = literal.getEnd() - 1;
  const rawSpecifier = text.slice(specStart, specEnd);
  const pathText = literal.text.split(/[?#]/, 1)[0] ?? "";
  const suffix = literal.text.slice(pathText.length);
  const rawPathLength =
    suffix.length === 0
      ? rawSpecifier.length
      : rawSpecifier.endsWith(suffix) &&
          rawSpecifier[rawSpecifier.length - suffix.length - 1] !== "\\"
        ? rawSpecifier.length - suffix.length
        : undefined;
  const resolved = resolveRelativeCandidate({
    file,
    raw: literal.text,
    start: specStart,
    index,
    sourceMoved,
  });
  if (!resolved) return undefined;
  if (rawPathLength === undefined)
    return {
      ...resolved,
      start: specStart,
      end: specEnd,
      text: rawSpecifier,
      kind: "ambiguous",
      resolvedText: literal.text,
    };
  const pathRaw = rawSpecifier.slice(0, rawPathLength);
  // Import-family hits keep the line scanner's report shape unless the literal needs decoding.
  return {
    ...resolved,
    start: specStart,
    end: specStart + rawPathLength,
    text: pathRaw,
    ...(viLifecycle || pathText !== pathRaw ? { resolvedText: pathText } : {}),
  };
}

/**
 * One AST pass per TS/JS candidate blob; returns relative specifiers of import / export ... from /
 * import() / require() / vi lifecycle calls in UTF-16 offsets, including declarations whose
 * specifier sits on a later line than the keyword (multi-line import/export).
 */
export function astSpecifierCandidates(input: {
  text: string;
  file: string;
  moves: readonly MoveEntry[];
  files: ReadonlySet<string>;
  dirs: ReadonlySet<string>;
}): Candidate[] {
  const { text, file, moves, files, dirs } = input;
  // No raw-text pre-filter: the relative test applies to the decoded literal (`\x2e\x2e/` too).
  if (!/\.(?:ts|tsx|js|mjs|cjs)$/.test(file)) return [];
  const ts = requireFromModule("typescript") as typeof TypeScript;
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const result: Candidate[] = [];
  const index: CandidateIndex = { moves, files, dirs };
  const sourceMoved = mapMovedPath(file, moves) !== undefined;
  const visit = (node: TypeScript.Node): void => {
    const specifier = relativeSpecifierLiteral(ts, node);
    const candidate = specifier
      ? literalCandidate({ specifier, ast, text, file, index, sourceMoved })
      : undefined;
    if (candidate) result.push(candidate);
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return result;
}
