import ts from "typescript";

// gh 起動の性質検査 (U-CMDINPUT-020 / L6 §8.5a)。起動点の一覧は持たず、
// AST 走査が見つけた全ての gh 起動に timeout と ghCommandEnv(process.env) を要求する。

const ghExecutors = new Set(["execFileSync", "spawnSync", "spawn", "run", "runGh"]);
const ATTESTATION_SITE =
  "src/feedback/adapters/gh-attestation-verifier.ts:createGhAttestationVerifier";

export interface GhLaunch {
  site: string;
  call: ts.CallExpression;
}

export interface GhExemption {
  site: string;
  kind: "unresolved" | "timeout-only";
  count: number;
  oracle: string;
  reason: string;
}

export function calleeName(call: ts.CallExpression): string {
  const expression = call.expression;
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return "";
}

function functionPath(node: ts.Node): string {
  const names: string[] = [];
  for (let current = node.parent; current; current = current.parent) {
    if (!ts.isFunctionLike(current)) continue;
    const name =
      current.name ?? (ts.isPropertyAssignment(current.parent) ? current.parent.name : undefined);
    if (name) names.unshift(name.getText());
  }
  return names.join(".") || "<module>";
}

function stringEquals(node: ts.Expression | undefined, value: string): boolean {
  return node !== undefined && ts.isStringLiteralLike(node) && node.text === value;
}

function isAttestationDefault(call: ts.CallExpression, site: string): boolean {
  if (site !== ATTESTATION_SITE || calleeName(call) !== "defaultRunner") return false;
  const binary = call.arguments[0];
  return (
    stringEquals(binary, "gh") ||
    (binary !== undefined &&
      ts.isBinaryExpression(binary) &&
      binary.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
      stringEquals(binary.right, "gh"))
  );
}

function isVersionProbe(call: ts.CallExpression, path: string): boolean {
  const args = call.arguments[1];
  return (
    path === "src/cli/distribution.ts" &&
    args !== undefined &&
    ts.isArrayLiteralExpression(args) &&
    args.elements.length === 1 &&
    stringEquals(args.elements[0], "--version")
  );
}

function isPropertyAccess(
  expression: ts.Expression | undefined,
  object: string,
  property: string,
): boolean {
  return (
    expression !== undefined &&
    ts.isPropertyAccessExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    expression.expression.text === object &&
    expression.name.text === property
  );
}

function isTeamSpawn(call: ts.CallExpression): boolean {
  if (
    calleeName(call) !== "spawn" ||
    !isPropertyAccess(call.arguments[0], "invocation", "command")
  ) {
    return false;
  }
  for (let current = call.parent; current; current = current.parent) {
    if (ts.isCallExpression(current) && calleeName(current) === "executeTeamRunPlan") return true;
  }
  return false;
}

export function callOptions(
  call: ts.CallExpression | undefined,
): ts.ObjectLiteralExpression | undefined {
  const options = call?.arguments[2];
  if (!options) return undefined;
  if (ts.isObjectLiteralExpression(options)) return options;
  if (!ts.isIdentifier(options)) return undefined;
  const block = ts.findAncestor(options, ts.isBlock);
  for (const statement of block?.statements ?? []) {
    if (
      !ts.isVariableStatement(statement) ||
      statement.end > options.getStart() ||
      !(statement.declarationList.flags & ts.NodeFlags.Const)
    ) {
      continue;
    }
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === options.text) {
        const value = declaration.initializer;
        return value && ts.isObjectLiteralExpression(value) ? value : undefined;
      }
    }
  }
  return undefined;
}

export function propertyName(name: ts.PropertyName | undefined): string | undefined {
  if (name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name))) return name.text;
  if (name && ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression)) {
    return name.expression.text;
  }
  return undefined;
}

export function optionValue(options: ts.ObjectLiteralExpression | undefined, name: string) {
  const member = options?.properties.find((property) => propertyName(property.name) === name);
  return member && ts.isPropertyAssignment(member) ? member.initializer : undefined;
}

export function scanGhSource(files: { path: string; text: string }[]): {
  launches: GhLaunch[];
  teamSpawns: (ts.ObjectLiteralExpression | undefined)[];
} {
  const launches: GhLaunch[] = [];
  const teamSpawns: (ts.ObjectLiteralExpression | undefined)[] = [];
  for (const { path, text } of files) {
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const literalGh =
          ghExecutors.has(calleeName(node)) && stringEquals(node.arguments[0], "gh");
        if (literalGh || calleeName(node) === "defaultRunner") {
          const site = `${path}:${functionPath(node)}`;
          if ((literalGh && !isVersionProbe(node, path)) || isAttestationDefault(node, site)) {
            launches.push({ site, call: node });
          }
        }
        if (path === "src/cli.ts" && isTeamSpawn(node)) teamSpawns.push(callOptions(node));
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { launches, teamSpawns };
}

type Class = "ok" | "unresolved" | "timeout-only" | "no-timeout" | "no-env";

function hasGhEnv(options: ts.ObjectLiteralExpression): boolean {
  const env = optionValue(options, "env");
  return (
    env !== undefined &&
    ts.isCallExpression(env) &&
    calleeName(env) === "ghCommandEnv" &&
    env.arguments.length === 1 &&
    isPropertyAccess(env.arguments[0], "process", "env")
  );
}

function classify(launch: GhLaunch): Class[] {
  const options = callOptions(launch.call);
  if (!options) return ["unresolved"];
  const timeout = optionValue(options, "timeout");
  const classes: Class[] = [];
  if (!hasGhEnv(options)) classes.push("no-env");
  if (timeout === undefined) classes.push("no-timeout");
  else if (!(ts.isIdentifier(timeout) && timeout.text === "GH_COMMAND_TIMEOUT_MS")) {
    classes.push("timeout-only");
  }
  return classes.length === 0 ? ["ok"] : classes;
}

/** 違反を `gh-launch-...:<site>` の形で返す。空配列なら性質を満たす。 */
export function checkGhLaunches(launches: GhLaunch[], exemptions: GhExemption[]): string[] {
  if (launches.length === 0) return ["gh-launch-scan-empty"];
  const findings: string[] = [];
  const used = new Map<string, number>();
  const key = (site: string, kind: string) => `${site}\u0000${kind}`;
  const hasRow = (site: string, kind: string) =>
    exemptions.some((row) => row.site === site && row.kind === kind);
  for (const launch of launches) {
    const classes = classify(launch);
    const { site } = launch;
    if (classes.includes("unresolved")) {
      used.set(key(site, "unresolved"), (used.get(key(site, "unresolved")) ?? 0) + 1);
      if (!hasRow(site, "unresolved")) findings.push(`gh-launch-unresolved-options:${site}`);
      continue;
    }
    if (classes.includes("no-env")) findings.push(`gh-launch-without-ghcommandenv:${site}`);
    if (classes.includes("no-timeout")) findings.push(`gh-launch-without-timeout:${site}`);
    if (classes.includes("timeout-only")) {
      used.set(key(site, "timeout-only"), (used.get(key(site, "timeout-only")) ?? 0) + 1);
      if (!hasRow(site, "timeout-only")) findings.push(`gh-launch-without-timeout:${site}`);
    }
  }
  for (const row of exemptions) {
    const actual = used.get(key(row.site, row.kind)) ?? 0;
    if (actual === 0) findings.push(`gh-exemption-stale:${row.site}`);
    else if (actual !== row.count) findings.push(`gh-exemption-count-mismatch:${row.site}`);
    if (!row.oracle || !row.reason) findings.push(`gh-exemption-incomplete:${row.site}`);
  }
  return findings;
}
