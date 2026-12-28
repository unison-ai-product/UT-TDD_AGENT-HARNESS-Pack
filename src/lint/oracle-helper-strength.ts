/**
 * test の callback が持つ assertion の強さを、同じ file の helper を辿って求める。
 * `ddd-tdd-rules` の `test-oracle-strength` が使う純粋関数。
 */

import ts from "typescript";

function assertionSummary(text: string): { hasAssertion: boolean; weakOnly: boolean } {
  const expectCount = (text.match(/\bexpect\s*\(/g) ?? []).length;
  const assertCount = (text.match(/\bassert(?:\.|\s*\()/g) ?? []).length;
  if (expectCount === 0 && assertCount === 0) return { hasAssertion: false, weakOnly: false };
  const weakMatcherCount = (text.match(/\.toBe(?:Truthy|Falsy)\s*\(\s*\)/g) ?? []).length;
  return {
    hasAssertion: true,
    weakOnly: assertCount === 0 && expectCount > 0 && expectCount === weakMatcherCount,
  };
}

type OracleStrength = 0 | 1 | 2;

interface OracleHelperBinding {
  name: string;
  helper: ts.FunctionDeclaration | ts.VariableDeclaration | null;
  overloadSignature: boolean;
}

interface OracleScope {
  parent: OracleScope | null;
  bindings: Map<string, OracleHelperBinding[]>;
}

interface OracleCallSite {
  node: ts.CallExpression;
  scope: OracleScope;
}

interface OracleHelperIndex {
  scopeAtNode: WeakMap<ts.Node, OracleScope>;
  writes: Set<string>;
}

function oracleStrength(summary: { hasAssertion: boolean; weakOnly: boolean }): OracleStrength {
  if (!summary.hasAssertion) return 0;
  if (summary.weakOnly) return 1;
  return 2;
}

function isFunctionLikeNode(node: ts.Node): boolean {
  return ts.isFunctionLike(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node);
}

function walkOracleBody(body: ts.Node, visitNode: (node: ts.Node) => void): void {
  const visit = (node: ts.Node, root: boolean): void => {
    if (!root && isFunctionLikeNode(node)) return;
    visitNode(node);
    ts.forEachChild(node, (child) => visit(child, false));
  };
  visit(body, true);
}

function boundIdentifiers(name: ts.BindingName): ts.Identifier[] {
  if (ts.isIdentifier(name)) return [name];
  const identifiers: ts.Identifier[] = [];
  for (const element of name.elements) {
    if (ts.isOmittedExpression(element)) continue;
    identifiers.push(...boundIdentifiers(element.name));
  }
  return identifiers;
}

function collectWrittenNames(target: ts.Node, names: Set<string>): void {
  if (ts.isParenthesizedExpression(target)) {
    collectWrittenNames(target.expression, names);
    return;
  }
  if (ts.isIdentifier(target)) {
    names.add(target.text);
    return;
  }
  if (ts.isArrayLiteralExpression(target)) {
    for (const element of target.elements) {
      if (ts.isSpreadElement(element)) collectWrittenNames(element.expression, names);
      else if (!ts.isOmittedExpression(element)) collectWrittenNames(element, names);
    }
    return;
  }
  if (ts.isObjectLiteralExpression(target)) {
    for (const property of target.properties) {
      if (ts.isShorthandPropertyAssignment(property)) names.add(property.name.text);
      else if (ts.isPropertyAssignment(property)) collectWrittenNames(property.initializer, names);
      else if (ts.isSpreadAssignment(property)) collectWrittenNames(property.expression, names);
    }
    return;
  }
  if (ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    collectWrittenNames(target.left, names);
    return;
  }
}

function addBinding(
  scope: OracleScope,
  name: string,
  options: {
    helper?: OracleHelperBinding["helper"];
    overloadSignature?: boolean;
  } = {},
): void {
  const bindings = scope.bindings.get(name) ?? [];
  bindings.push({
    name,
    helper: options.helper ?? null,
    overloadSignature: options.overloadSignature ?? false,
  });
  scope.bindings.set(name, bindings);
}

function addBindingName(scope: OracleScope, name: ts.BindingName): void {
  for (const identifier of boundIdentifiers(name)) addBinding(scope, identifier.text);
}

function addVariableDeclaration(scope: OracleScope, declaration: ts.VariableDeclaration): void {
  if (ts.isIdentifier(declaration.name)) {
    const list = declaration.parent;
    const isConst = ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0;
    const initializer = declaration.initializer;
    const helper =
      isConst &&
      initializer &&
      (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))
        ? declaration
        : null;
    addBinding(scope, declaration.name.text, { helper });
    return;
  }
  addBindingName(scope, declaration.name);
}

function addStatementBindings(scope: OracleScope, statement: ts.Statement): void {
  if (ts.isFunctionDeclaration(statement) && statement.name) {
    addBinding(scope, statement.name.text, {
      helper: statement.body ? statement : null,
      overloadSignature: !statement.body,
    });
    return;
  }
  if (ts.isVariableStatement(statement)) {
    for (const declaration of statement.declarationList.declarations) {
      addVariableDeclaration(scope, declaration);
    }
    return;
  }
  if ((ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) && statement.name) {
    addBinding(scope, statement.name.text);
  }
}

function addDirectDeclarations(scope: OracleScope, statements: readonly ts.Statement[]): void {
  for (const statement of statements) addStatementBindings(scope, statement);
}

function addImportBindings(scope: OracleScope, sourceFile: ts.SourceFile): void {
  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      if (!clause) continue;
      if (clause.name) addBinding(scope, clause.name.text);
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) addBinding(scope, bindings.name.text);
      else if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) addBinding(scope, element.name.text);
      }
    } else if (ts.isImportEqualsDeclaration(statement)) {
      addBinding(scope, statement.name.text);
    }
  }
}

function addFunctionVarBindings(scope: OracleScope, functionNode: ts.Node): void {
  const body = (functionNode as ts.FunctionLikeDeclaration).body;
  if (!body) return;
  const visitVar = (node: ts.Node): void => {
    if (node !== body && isFunctionLikeNode(node)) return;
    if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.BlockScoped) === 0) {
      for (const declaration of node.declarations) addBindingName(scope, declaration.name);
    }
    ts.forEachChild(node, visitVar);
  };
  visitVar(body);
}

function makeScope(node: ts.Node, parent: OracleScope): OracleScope {
  const scope: OracleScope = { parent, bindings: new Map() };
  if (ts.isSourceFile(node)) {
    addDirectDeclarations(scope, node.statements);
    addImportBindings(scope, node);
  } else if (ts.isBlock(node) || ts.isModuleBlock(node)) {
    addDirectDeclarations(scope, node.statements);
  } else if (ts.isCaseBlock(node)) {
    for (const clause of node.clauses) addDirectDeclarations(scope, clause.statements);
  } else if (ts.isCatchClause(node)) {
    if (node.variableDeclaration) addBindingName(scope, node.variableDeclaration.name);
  } else if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
    if (node.initializer && ts.isVariableDeclarationList(node.initializer)) {
      for (const declaration of node.initializer.declarations) {
        addVariableDeclaration(scope, declaration);
      }
    }
  } else if (ts.isFunctionLike(node)) {
    for (const parameter of node.parameters) addBindingName(scope, parameter.name);
    if (ts.isFunctionExpression(node) && node.name) addBinding(scope, node.name.text);
    addFunctionVarBindings(scope, node);
  } else if (ts.isClassExpression(node) && node.name) {
    addBinding(scope, node.name.text);
  }
  return scope;
}

function isScopeNode(node: ts.Node): boolean {
  return (
    ts.isBlock(node) ||
    ts.isModuleBlock(node) ||
    ts.isCaseBlock(node) ||
    ts.isFunctionLike(node) ||
    ts.isClassDeclaration(node) ||
    ts.isClassExpression(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isCatchClause(node)
  );
}

export function oracleHelperIndex(sourceFile: ts.SourceFile): OracleHelperIndex {
  const scopeAtNode = new WeakMap<ts.Node, OracleScope>();
  const writes = new Set<string>();
  const rootScope: OracleScope = { parent: null, bindings: new Map() };

  const visit = (node: ts.Node, parentScope: OracleScope): void => {
    let scope = parentScope;
    if (node !== sourceFile && isScopeNode(node)) scope = makeScope(node, parentScope);
    scopeAtNode.set(node, scope);

    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      collectWrittenNames(node.left, writes);
    } else if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
      if (
        node.operator === ts.SyntaxKind.PlusPlusToken ||
        node.operator === ts.SyntaxKind.MinusMinusToken
      ) {
        collectWrittenNames(node.operand, writes);
      }
    } else if (ts.isForInStatement(node) || ts.isForOfStatement(node)) {
      if (!ts.isVariableDeclarationList(node.initializer))
        collectWrittenNames(node.initializer, writes);
    }
    ts.forEachChild(node, (child) => visit(child, scope));
  };

  visit(sourceFile, makeScope(sourceFile, rootScope));
  return { scopeAtNode, writes };
}

function shallowCalls(node: ts.Node, scopeAtNode: WeakMap<ts.Node, OracleScope>): OracleCallSite[] {
  const calls: OracleCallSite[] = [];
  walkOracleBody(node, (current) => {
    if (ts.isCallExpression(current) && ts.isIdentifier(current.expression)) {
      const scope = scopeAtNode.get(current);
      if (scope) calls.push({ node: current, scope });
    }
  });
  return calls;
}

function resolveOracleHelper(
  name: string,
  scope: OracleScope,
  writes: Set<string>,
): ts.FunctionDeclaration | ts.VariableDeclaration | null {
  for (let current: OracleScope | null = scope; current; current = current.parent) {
    const bindings = current.bindings.get(name);
    if (!bindings) continue;
    const concreteBindings = bindings.filter((binding) => !binding.overloadSignature);
    if (concreteBindings.length !== 1 || writes.has(name)) return null;
    return concreteBindings[0]?.helper ?? null;
  }
  return null;
}

function helperBody(helper: ts.FunctionDeclaration | ts.VariableDeclaration): ts.Node | null {
  if (ts.isFunctionDeclaration(helper)) return helper.body ?? null;
  const initializer = helper.initializer;
  if (!initializer || (!ts.isArrowFunction(initializer) && !ts.isFunctionExpression(initializer))) {
    return null;
  }
  return initializer.body;
}

function helperAstStrength(body: ts.Node): OracleStrength {
  let expectCount = 0;
  let assertCount = 0;
  let weakMatcherCount = 0;
  walkOracleBody(body, (node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee) && callee.text === "expect") expectCount += 1;
      if (
        (ts.isIdentifier(callee) && callee.text === "assert") ||
        (ts.isPropertyAccessExpression(callee) &&
          ts.isIdentifier(callee.expression) &&
          callee.expression.text === "assert")
      ) {
        assertCount += 1;
      }
      if (
        ts.isPropertyAccessExpression(callee) &&
        (callee.name.text === "toBeTruthy" || callee.name.text === "toBeFalsy") &&
        node.arguments.length === 0
      ) {
        weakMatcherCount += 1;
      }
    }
  });
  if (expectCount === 0 && assertCount === 0) return 0;
  if (assertCount === 0 && expectCount > 0 && expectCount === weakMatcherCount) return 1;
  return 2;
}

export function callbackOracleStrength(
  callbackBody: ts.Node,
  index: OracleHelperIndex,
  sourceFile: ts.SourceFile,
): OracleStrength {
  let strongest = oracleStrength(assertionSummary(callbackBody.getText(sourceFile)));
  const queue = shallowCalls(callbackBody, index.scopeAtNode).map((call) => ({
    ...call,
    depth: 1,
  }));
  const visited = new Set<ts.Node>();
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const entry = queue[cursor];
    if (!entry || entry.depth > 3) continue;
    const name = (entry.node.expression as ts.Identifier).text;
    const helper = resolveOracleHelper(name, entry.scope, index.writes);
    if (!helper || visited.has(helper)) continue;
    visited.add(helper);
    const body = helperBody(helper);
    if (!body) continue;
    strongest = Math.max(strongest, helperAstStrength(body)) as OracleStrength;
    if (entry.depth < 3) {
      queue.push(
        ...shallowCalls(body, index.scopeAtNode).map((call) => ({
          ...call,
          depth: entry.depth + 1,
        })),
      );
    }
  }
  return strongest;
}
