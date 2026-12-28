import { posix } from "node:path";
import ts from "typescript";

/**
 * Independent comparison for CANDIDATE-U-PKBIN-037/038: every relative reference of a tree with the
 * file TypeScript's own resolver finds. It does not call the projection under test.
 */
const RELATIVE = /^\.\.?(?:\/|$)/;
const CODE = /\.(?:ts|tsx|js|mjs|cjs)$/;
const MOCKS = ["vi.mock", "vi.doMock", "vi.unmock", "vi.doUnmock"];
const OPTIONS: ts.CompilerOptions = {
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowImportingTsExtensions: true,
  allowJs: true,
  noEmit: true,
  resolveJsonModule: true,
};

function references(path: string, text: string): { kind: string; specifier: string }[] {
  const ast = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const found: { kind: string; specifier: string }[] = [];
  const add = (kind: string, node: ts.Node | undefined): void => {
    if (node && ts.isStringLiteralLike(node) && RELATIVE.test(node.text))
      found.push({ kind, specifier: node.text });
  };
  const walk = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) add("import", node.moduleSpecifier);
    if (ts.isExportDeclaration(node)) add("export", node.moduleSpecifier);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
      add("import-type", node.argument.literal);
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(ast);
      if (callee === "import" || callee === "require" || MOCKS.includes(callee))
        add(callee, node.arguments[0]);
    }
    if (ts.isNewExpression(node) && node.expression.getText(ast) === "URL")
      if (node.arguments?.[1]?.getText(ast) === "import.meta.url") add("url", node.arguments[0]);
    ts.forEachChild(node, walk);
  };
  walk(ast);
  return found;
}

/** One line per reference: `<file> #<n> <kind> -> <resolved path>`, or the specifier if unresolved. */
export function referenceTargets(tree: ReadonlyMap<string, string>): string[] {
  const directories = new Set<string>(["."]);
  for (const path of tree.keys())
    for (let dir = posix.dirname(path); dir !== "."; dir = posix.dirname(dir)) directories.add(dir);
  const relative = (path: string): string => posix.relative("/r", path.replace(/\\/g, "/")) || ".";
  const host: ts.ModuleResolutionHost = {
    fileExists: (path) => tree.has(relative(path)),
    readFile: (path) => tree.get(relative(path)),
    directoryExists: (path) => directories.has(relative(path)),
  };
  const lines: string[] = [];
  for (const [path, text] of tree) {
    if (!CODE.test(path)) continue;
    references(path, text).forEach(({ kind, specifier }, index) => {
      const bare = specifier.replace(/[?#].*$/, "");
      const exact = posix.join(posix.dirname(path), bare).replace(/\/$/, "");
      const target =
        tree.has(exact) || (kind === "url" && directories.has(exact))
          ? exact
          : ts.resolveModuleName(bare, `/r/${path}`, OPTIONS, host).resolvedModule
              ?.resolvedFileName;
      const shown = target ? relative(target.startsWith("/r") ? target : `/r/${target}`) : null;
      lines.push(`${path} #${index} ${kind} -> ${shown ?? `unresolved ${specifier}`}`);
    });
  }
  return lines.sort();
}
