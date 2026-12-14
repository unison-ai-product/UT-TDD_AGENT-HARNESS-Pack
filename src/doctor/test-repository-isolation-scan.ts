import ts from "typescript";
import {
  isDirectRepositoryRead,
  isProcessReference,
  isWriteCapableOpen,
  MUTATION_TARGET_ARGS,
  memberName,
  REPOSITORY_READ_APIS,
  REPOSITORY_WRITE_APIS,
  type RepositoryReadMode,
  staticPath,
  writeApiName,
} from "./test-repository-isolation.ts";

export interface InspectedSource {
  modeCalls: Record<RepositoryReadMode, number>;
  forbidden: boolean;
  unclassified: number;
}

interface ScanContext {
  file: ts.SourceFile;
  readAliases: Map<string, string>;
  writeAliases: Map<string, string>;
  pathAliases: Map<string, string>;
  processAliases: Set<string>;
  envAliases: Set<string>;
  declared: Set<string>;
  headFunctionAliases: Set<string>;
  headRootAliases: Set<string>;
  liveEnvBinding: boolean;
}

const NON_PATH_GLOBALS = new Set([
  "process",
  "globalThis",
  "Bun",
  "require",
  "undefined",
  "__dirname",
]);
const LIVE_ENV_KEYS = ["INIT_CWD", "PWD"];

function containsHead(ctx: ScanContext, node: ts.Node): boolean {
  if (ts.isIdentifier(node) && ctx.headRootAliases.has(node.text)) return true;
  if (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    ctx.headFunctionAliases.has(node.expression.text)
  )
    return true;
  let found = false;
  ts.forEachChild(node, (child) => {
    if (containsHead(ctx, child)) found = true;
  });
  return found;
}

function isProcessRef(ctx: ScanContext, node: ts.Expression): boolean {
  return isProcessReference(node) || (ts.isIdentifier(node) && ctx.processAliases.has(node.text));
}

function isEnvReference(ctx: ScanContext, node: ts.Expression): boolean {
  return (
    (ts.isIdentifier(node) && ctx.envAliases.has(node.text)) ||
    (ts.isPropertyAccessExpression(node) &&
      node.name.text === "env" &&
      (isProcessReference(node.expression) ||
        (ts.isIdentifier(node.expression) && ctx.processAliases.has(node.expression.text))))
  );
}

function collectDeclaredNames(ctx: ScanContext, node: ts.Node): void {
  if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name)
    ctx.declared.add(node.name.text);
  if (ts.isParameter(node) || ts.isVariableDeclaration(node) || ts.isBindingElement(node)) {
    const names: ts.Node[] = [node.name];
    while (names.length > 0) {
      const name = names.pop();
      if (!name) break;
      if (ts.isIdentifier(name)) ctx.declared.add(name.text);
      else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name))
        for (const element of name.elements)
          if (ts.isBindingElement(element)) names.push(element.name);
    }
  }
  if (ts.isImportSpecifier(node) || ts.isNamespaceImport(node) || ts.isImportClause(node))
    if (node.name) ctx.declared.add(node.name.text);
}

function collectEnvBindings(ctx: ScanContext, node: ts.Node): void {
  if (
    ts.isVariableDeclaration(node) &&
    ts.isObjectBindingPattern(node.name) &&
    node.initializer &&
    isEnvReference(ctx, node.initializer)
  )
    for (const element of node.name.elements) {
      const key = element.propertyName?.getText(ctx.file) ?? element.name.getText(ctx.file);
      if (LIVE_ENV_KEYS.includes(key)) ctx.liveEnvBinding = true;
    }
  if (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.initializer &&
    isEnvReference(ctx, node.initializer)
  )
    ctx.envAliases.add(node.name.text);
}

function collectImportAliases(ctx: ScanContext, node: ts.Node): void {
  if (
    !(
      ts.isImportDeclaration(node) &&
      node.importClause?.namedBindings &&
      ts.isNamedImports(node.importClause.namedBindings)
    )
  )
    return;
  for (const element of node.importClause.namedBindings.elements) {
    const imported = element.propertyName?.text ?? element.name.text;
    if (REPOSITORY_READ_APIS.has(imported)) ctx.readAliases.set(element.name.text, imported);
    if (REPOSITORY_WRITE_APIS.has(imported)) ctx.writeAliases.set(element.name.text, imported);
    if (imported === "headSnapshotRoot") ctx.headFunctionAliases.add(element.name.text);
  }
}

function collectInitializerAliases(ctx: ScanContext, node: ts.Node): void {
  if (!(ts.isVariableDeclaration(node) && node.initializer)) return;
  if (ts.isObjectBindingPattern(node.name)) {
    for (const element of node.name.elements) {
      const imported = element.propertyName?.getText(ctx.file) ?? element.name.getText(ctx.file);
      if (REPOSITORY_READ_APIS.has(imported) && ts.isIdentifier(element.name))
        ctx.readAliases.set(element.name.text, imported);
      if (REPOSITORY_WRITE_APIS.has(imported) && ts.isIdentifier(element.name))
        ctx.writeAliases.set(element.name.text, imported);
    }
    return;
  }
  if (!ts.isIdentifier(node.name)) return;
  const target = memberName(node.initializer);
  const canonical = target ? (ctx.readAliases.get(target) ?? target) : null;
  if (canonical && REPOSITORY_READ_APIS.has(canonical))
    ctx.readAliases.set(node.name.text, canonical);
  const writeCanonical = target ? (ctx.writeAliases.get(target) ?? target) : null;
  if (writeCanonical && REPOSITORY_WRITE_APIS.has(writeCanonical))
    ctx.writeAliases.set(node.name.text, writeCanonical);
  if (ts.isIdentifier(node.initializer) && ctx.headFunctionAliases.has(node.initializer.text))
    ctx.headFunctionAliases.add(node.name.text);
  const value = staticPath(node.initializer, ctx.pathAliases);
  if (value !== null) ctx.pathAliases.set(node.name.text, value);
  if (
    isProcessReference(node.initializer) ||
    (ts.isIdentifier(node.initializer) && ctx.processAliases.has(node.initializer.text))
  )
    ctx.processAliases.add(node.name.text);
  if (containsHead(ctx, node.initializer)) ctx.headRootAliases.add(node.name.text);
}

// 宣言名と import alias は構文だけで決まるので 1 回の走査で集め、状態に依存する変数宣言だけを不動点まで繰り返す。
function collectSyntax(ctx: ScanContext, node: ts.Node, vars: ts.VariableDeclaration[]): void {
  collectDeclaredNames(ctx, node);
  collectImportAliases(ctx, node);
  if (ts.isVariableDeclaration(node)) vars.push(node);
  ts.forEachChild(node, (child) => collectSyntax(ctx, child, vars));
}

function isRepositoryConsumer(call: ts.CallExpression): boolean {
  const name = memberName(call.expression) ?? "";
  return !/^(?:expect|to(?:Be|Equal|Contain|Match|Have|Throw))/.test(name);
}

function isStaticallyDead(node: ts.Node): boolean {
  for (let current: ts.Node | undefined = node; current; current = current.parent) {
    if (
      ts.isIfStatement(current) &&
      current.expression.kind === ts.SyntaxKind.FalseKeyword &&
      current.thenStatement.pos <= node.pos &&
      node.end <= current.thenStatement.end
    )
      return true;
    if (
      ts.isBinaryExpression(current) &&
      current.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
      current.left.kind === ts.SyntaxKind.FalseKeyword &&
      current.right.pos <= node.pos &&
      node.end <= current.right.end
    )
      return true;
  }
  return false;
}

function isConsumedRootCall(ctx: ScanContext, node: ts.CallExpression): boolean {
  if (ts.isExpressionStatement(node.parent) || ts.isVoidExpression(node.parent)) return false;
  if (ts.isCallExpression(node.parent)) return isRepositoryConsumer(node.parent);
  if (!ts.isVariableDeclaration(node.parent) || !ts.isIdentifier(node.parent.name))
    return ts.isReturnStatement(node.parent);
  const declarationName = node.parent.name;
  const name = declarationName.text;
  let consumed = false;
  const findUse = (candidate: ts.Node): void => {
    if (
      ts.isIdentifier(candidate) &&
      candidate.text === name &&
      candidate !== declarationName &&
      ts.isCallExpression(candidate.parent) &&
      candidate.parent.arguments.includes(candidate) &&
      isRepositoryConsumer(candidate.parent)
    )
      consumed = true;
    ts.forEachChild(candidate, findUse);
  };
  findUse(ctx.file);
  return consumed;
}

// 解決できない自由変数 (宣言の無い識別子) をpath引数に持つread sinkは分類できない。
function hasUndeclaredIdentifier(ctx: ScanContext, node: ts.Node): boolean {
  if (ts.isIdentifier(node))
    return !ctx.declared.has(node.text) && !NON_PATH_GLOBALS.has(node.text);
  if (ts.isCallExpression(node))
    return node.arguments.some((argument) => hasUndeclaredIdentifier(ctx, argument));
  if (ts.isPropertyAccessExpression(node)) return hasUndeclaredIdentifier(ctx, node.expression);
  if (ts.isPropertyAssignment(node)) return hasUndeclaredIdentifier(ctx, node.initializer);
  let found = false;
  ts.forEachChild(node, (child) => {
    if (hasUndeclaredIdentifier(ctx, child)) found = true;
  });
  return found;
}

function isWriteToHeadRoot(ctx: ScanContext, node: ts.CallExpression): boolean {
  const writeName = writeApiName(node, ctx.writeAliases);
  const targetArgs = writeName
    ? writeName === "open" || writeName === "openSync" || writeName === "createWriteStream"
      ? isWriteCapableOpen(node, writeName)
        ? [0]
        : []
      : (MUTATION_TARGET_ARGS[writeName] ?? [])
    : [];
  return targetArgs.some(
    (index) => node.arguments[index] && containsHead(ctx, node.arguments[index]),
  );
}

function isLiveRootSourceNode(node: ts.Node): boolean {
  if (ts.isIdentifier(node) && node.text === "__dirname") return true;
  if (
    ts.isPropertyAccessExpression(node) &&
    ts.isMetaProperty(node.expression) &&
    ["dirname", "url"].includes(node.name.text)
  )
    return true;
  return (
    ts.isImportDeclaration(node) &&
    ts.isStringLiteral(node.moduleSpecifier) &&
    ["process", "node:process"].includes(node.moduleSpecifier.text)
  );
}

function isLiveEnvAccess(ctx: ScanContext, node: ts.Node): boolean {
  if (
    ts.isPropertyAccessExpression(node) &&
    LIVE_ENV_KEYS.includes(node.name.text) &&
    isEnvReference(ctx, node.expression)
  )
    return true;
  if (
    ts.isElementAccessExpression(node) &&
    ts.isStringLiteralLike(node.argumentExpression) &&
    LIVE_ENV_KEYS.includes(node.argumentExpression.text) &&
    isEnvReference(ctx, node.expression)
  )
    return true;
  if (
    ts.isElementAccessExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    isProcessRef(ctx, node.expression.expression) &&
    node.expression.name.text === "env" &&
    ts.isStringLiteralLike(node.argumentExpression) &&
    LIVE_ENV_KEYS.includes(node.argumentExpression.text)
  )
    return true;
  return (
    ts.isPropertyAccessExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    isProcessRef(ctx, node.expression.expression) &&
    node.expression.name.text === "env" &&
    LIVE_ENV_KEYS.includes(node.name.text)
  );
}

function isLiveProcessAccess(ctx: ScanContext, node: ts.Node): boolean {
  if (
    ts.isVariableDeclaration(node) &&
    ts.isObjectBindingPattern(node.name) &&
    node.name.elements.some(
      (element) =>
        element.propertyName?.getText(ctx.file) === "cwd" ||
        element.name.getText(ctx.file) === "cwd",
    ) &&
    node.initializer &&
    isProcessReference(node.initializer)
  )
    return true;
  if (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === "cwd" &&
    isProcessRef(ctx, node.expression) &&
    !(ts.isCallExpression(node.parent) && node.parent.expression === node)
  )
    return true;
  if (ts.isElementAccessExpression(node) && isProcessReference(node.expression)) return true;
  if (
    ts.isElementAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "globalThis" &&
    ts.isStringLiteralLike(node.argumentExpression) &&
    node.argumentExpression.text === "process"
  )
    return true;
  return (
    ts.isPropertyAccessExpression(node) &&
    isProcessRef(ctx, node.expression) &&
    node.name.text === "chdir"
  );
}

function isForbiddenNode(ctx: ScanContext, node: ts.Node): boolean {
  switch (node.kind) {
    case ts.SyntaxKind.Identifier:
    case ts.SyntaxKind.PropertyAccessExpression:
    case ts.SyntaxKind.ElementAccessExpression:
    case ts.SyntaxKind.ImportDeclaration:
    case ts.SyntaxKind.VariableDeclaration:
    case ts.SyntaxKind.CallExpression:
      break;
    default:
      return false;
  }
  return (
    isLiveRootSourceNode(node) ||
    isLiveEnvAccess(ctx, node) ||
    isLiveProcessAccess(ctx, node) ||
    (ts.isCallExpression(node) && isWriteToHeadRoot(ctx, node))
  );
}

function countReadCalls(
  ctx: ScanContext,
  node: ts.CallExpression,
  modeCalls: Record<RepositoryReadMode, number>,
): void {
  if (
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "cwd" &&
    isProcessRef(ctx, node.expression.expression)
  )
    modeCalls.isolated_fixture += 1;
  if (
    ts.isIdentifier(node.expression) &&
    ctx.headFunctionAliases.has(node.expression.text) &&
    !isStaticallyDead(node) &&
    isConsumedRootCall(ctx, node)
  )
    modeCalls.head_snapshot += 1;
  if (isDirectRepositoryRead(node, ctx.readAliases, ctx.pathAliases))
    modeCalls.isolated_fixture += 1;
}

function isUnclassifiedRead(ctx: ScanContext, node: ts.CallExpression): boolean {
  const rawName = memberName(node.expression);
  const readName = rawName ? (ctx.readAliases.get(rawName) ?? rawName) : null;
  const first = node.arguments[0];
  return Boolean(
    readName &&
      REPOSITORY_READ_APIS.has(readName) &&
      first &&
      staticPath(first, ctx.pathAliases) === null &&
      hasUndeclaredIdentifier(ctx, first),
  );
}

function stateSize(ctx: ScanContext): number {
  return (
    ctx.readAliases.size +
    ctx.writeAliases.size +
    ctx.pathAliases.size +
    ctx.processAliases.size +
    ctx.envAliases.size +
    ctx.declared.size +
    ctx.headFunctionAliases.size +
    ctx.headRootAliases.size +
    (ctx.liveEnvBinding ? 1 : 0)
  );
}

export function inspectSource(path: string, source: string): InspectedSource {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const ctx: ScanContext = {
    file,
    readAliases: new Map(),
    writeAliases: new Map(),
    pathAliases: new Map(),
    processAliases: new Set(["process"]),
    envAliases: new Set(),
    declared: new Set(),
    headFunctionAliases: new Set(["headSnapshotRoot"]),
    headRootAliases: new Set(),
    liveEnvBinding: false,
  };
  const vars: ts.VariableDeclaration[] = [];
  collectSyntax(ctx, file, vars);
  // 8 pass は不動点までの上限。状態 (alias 集合) が増えなくなった pass で打ち切っても結果は同じ。
  for (let pass = 0; pass < 8; pass += 1) {
    const before = stateSize(ctx);
    for (const declaration of vars) {
      collectEnvBindings(ctx, declaration);
      collectInitializerAliases(ctx, declaration);
    }
    if (stateSize(ctx) === before) break;
  }
  const modeCalls: Record<RepositoryReadMode, number> = {
    head_snapshot: 0,
    isolated_fixture: 0,
  };
  let forbidden = ctx.liveEnvBinding;
  let unclassified = 0;
  const visit = (node: ts.Node): void => {
    if (isForbiddenNode(ctx, node)) forbidden = true;
    if (ts.isCallExpression(node)) {
      countReadCalls(ctx, node, modeCalls);
      if (isUnclassifiedRead(ctx, node)) unclassified += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { modeCalls, forbidden, unclassified };
}
