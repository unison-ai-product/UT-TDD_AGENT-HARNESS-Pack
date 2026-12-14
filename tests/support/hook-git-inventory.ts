import { posix } from "node:path";
import ts from "typescript";
import { collectHookGitClosure } from "./hook-git-entry-closure.ts";

import { type HookGitFileExemption, isExemptHookGitSite } from "./hook-git-file-exemptions.ts";

export const hookReadOnlyGitPath = "src/git/hook-read-only-git.ts";
const runnerName = "runHookReadOnlyGit";
const nativeModules = new Set(["child_process", "node:child_process"]);
const runnerExecutors = new Set(["execFile", "execFileSync", "spawn", "spawnSync"]);
const shellExecutables = new Set(["bash", "sh", "cmd", "powershell", "pwsh"]);
const commandStringExecutors = new Set(["exec", "execSync"]);

type NativeCallCategory = "git" | "shell" | "nonliteral" | "exec";

export interface GitFinding {
  path: string;
  line: number;
  symbol: string;
  reason: string;
  category?: NativeCallCategory;
}

export interface GitSiteExemption {
  path: string;
  line: number;
  symbol: string;
  reason: string;
  issue: number;
}

function sourceText(node: ts.Node | undefined): string | undefined {
  return node && ts.isStringLiteralLike(node) ? node.text : undefined;
}

function runtimeImportNames(statement: ts.ImportDeclaration): [string, string][] {
  const clause = statement.importClause;
  if (!clause || clause.isTypeOnly) return [];
  const binding = clause.namedBindings;
  const names: [string, string][] = clause.name ? [[clause.name.text, "default"]] : [];
  if (!binding) return names;
  if (ts.isNamespaceImport(binding)) return [...names, [binding.name.text, "namespace"]];
  for (const entry of binding.elements) {
    if (!entry.isTypeOnly)
      names.push([entry.name.text, entry.propertyName?.text ?? entry.name.text]);
  }
  return names;
}

function isRunnerOrigin(path: string, specifier: string | undefined): boolean {
  if (!specifier?.startsWith(".")) return false;
  const target = posix.normalize(posix.join(posix.dirname(path), specifier));
  return target === hookReadOnlyGitPath;
}

function isModuleSpecifier(node: ts.Node): boolean {
  const owner = node.parent;
  if (ts.isImportDeclaration(owner) || ts.isExportDeclaration(owner)) {
    return owner.moduleSpecifier === node;
  }
  if (ts.isExternalModuleReference(owner)) return owner.expression === node;
  return (
    ts.isCallExpression(owner) &&
    owner.arguments[0] === node &&
    (owner.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(owner.expression) && owner.expression.text === "require"))
  );
}

function normalRunnerImport(
  path: string,
  statement: ts.ImportDeclaration,
): ts.ImportSpecifier | undefined {
  const clause = statement.importClause;
  const binding = clause?.namedBindings;
  if (!clause || clause.name || clause.isTypeOnly || !binding || !ts.isNamedImports(binding))
    return;
  if (!isRunnerOrigin(path, sourceText(statement.moduleSpecifier))) return;
  return binding.elements.find(
    (entry) => entry.name.text === runnerName && !entry.propertyName && !entry.isTypeOnly,
  );
}

function isRunnerDeclaration(node: ts.Node): node is ts.FunctionDeclaration {
  return (
    ts.isFunctionDeclaration(node) &&
    node.name?.text === runnerName &&
    node.body !== undefined &&
    node.modifiers?.some((part) => part.kind === ts.SyntaxKind.ExportKeyword) === true
  );
}

function runnerNativeImport(statement: ts.ImportDeclaration): string | undefined {
  const clause = statement.importClause;
  const binding = clause?.namedBindings;
  if (!clause || clause.name || clause.isTypeOnly || !binding || !ts.isNamedImports(binding))
    return;
  const names = binding.elements.filter((entry) => !entry.isTypeOnly);
  if (names.length !== 1 || names[0].propertyName || !runnerExecutors.has(names[0].name.text))
    return;
  return names[0].name.text;
}

function isImportBinding(node: ts.Node): boolean {
  return (
    ts.isImportClause(node.parent) ||
    ts.isImportSpecifier(node.parent) ||
    ts.isNamespaceImport(node.parent)
  );
}

function directCall(node: ts.Node): ts.CallExpression | undefined {
  return ts.isCallExpression(node.parent) &&
    node.parent.expression === node &&
    !node.parent.questionDotToken
    ? node.parent
    : undefined;
}

function enclosingFunction(node: ts.Node): ts.Node | undefined {
  for (let owner = node.parent; owner; owner = owner.parent) {
    if (ts.isFunctionLike(owner)) return owner;
  }
  return undefined;
}

function inlineExpression(node: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isNonNullExpression(node)
  ) {
    node = node.expression;
  }
  return node;
}

function hasInlineShellOption(call: ts.CallExpression): boolean {
  return call.arguments.slice(1).some((arg) => {
    const option = inlineExpression(arg);
    if (!ts.isObjectLiteralExpression(option)) return false;
    return option.properties.some((property) => {
      const name = property.name;
      if (!name || (ts.isIdentifier(name) ? name.text : sourceText(name)) !== "shell") return false;
      return (
        !ts.isPropertyAssignment(property) ||
        inlineExpression(property.initializer).kind !== ts.SyntaxKind.FalseKeyword
      );
    });
  });
}

function classifyNativeCall(name: string, call: ts.CallExpression): NativeCallCategory | undefined {
  if (commandStringExecutors.has(name)) return "exec";
  if (!runnerExecutors.has(name)) return undefined;
  const executable = sourceText(call.arguments[0]);
  if (hasInlineShellOption(call)) return "shell";
  if (executable === undefined) return "nonliteral";
  const basename = posix
    .basename(executable.replaceAll("\\", "/"))
    .toLowerCase()
    .replace(/\.exe$/, "");
  if (basename === "git") return "git";
  if (shellExecutables.has(basename)) return "shell";
  return undefined;
}

function isProcessExecPath(node: ts.Node | undefined): boolean {
  return (
    node !== undefined &&
    ts.isPropertyAccessExpression(node) &&
    !node.questionDotToken &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "process" &&
    node.name.text === "execPath"
  );
}

export function scanFile(
  path: string,
  file: ts.SourceFile,
): { findings: GitFinding[]; processExecPathCount: number } {
  const findings: GitFinding[] = [];
  const imports = file.statements.filter(ts.isImportDeclaration);
  const childImports = imports.filter((entry) =>
    nativeModules.has(sourceText(entry.moduleSpecifier) ?? ""),
  );
  const bindings = new Map(childImports.flatMap(runtimeImportNames));
  const uses = new Map<string, ts.Identifier[]>();
  function collectUses(node: ts.Node): void {
    if (ts.isIdentifier(node) && bindings.has(node.text) && !isImportBinding(node)) {
      const knownUses = uses.get(node.text) ?? [];
      knownUses.push(node);
      uses.set(node.text, knownUses);
    }
    ts.forEachChild(node, collectUses);
  }
  if (bindings.size) collectUses(file);

  const directExecutors = new Set<string>();
  const allowedImports = new Set<ts.Node>();
  for (const statement of childImports) {
    if (path === hookReadOnlyGitPath) continue;
    const clause = statement.importClause;
    const named = clause?.namedBindings;
    if (!clause || clause.isTypeOnly || clause.name || !named || !ts.isNamedImports(named))
      continue;
    const runtime = named.elements.filter((entry) => !entry.isTypeOnly);
    const recognized = runtime.filter(
      (binding) => !binding.propertyName && runnerExecutors.has(binding.name.text),
    );
    for (const entry of recognized) directExecutors.add(entry.name.text);
    const fullyAccounted = (entry: ts.ImportSpecifier): boolean => {
      const name = entry.name.text;
      const references = uses.get(name);
      return (
        !!references?.length &&
        references.every((node) => {
          const call = directCall(node);
          return call !== undefined && classifyNativeCall(name, call) === undefined;
        })
      );
    };
    if (
      runtime.length &&
      recognized.length === runtime.length &&
      recognized.every(fullyAccounted)
    ) {
      allowedImports.add(statement.moduleSpecifier);
    }
  }
  const runnerImportStatement = imports.find((entry) => normalRunnerImport(path, entry));
  const runnerImport = runnerImportStatement && normalRunnerImport(path, runnerImportStatement);
  const nativeImport =
    path === hookReadOnlyGitPath && childImports.length === 1 ? childImports[0] : undefined;
  const nativeName = nativeImport ? runnerNativeImport(nativeImport) : undefined;
  const runnerFunctions = file.statements.filter(isRunnerDeclaration);
  const runner =
    path === hookReadOnlyGitPath && runnerFunctions.length === 1 ? runnerFunctions[0] : undefined;
  let permittedNativeLaunch = false;
  let processExecPathCount = 0;

  function report(
    node: ts.Node,
    symbol: string,
    reason: string,
    category?: NativeCallCategory,
  ): void {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
    findings.push(
      category
        ? { path, line: line + 1, symbol, reason, category }
        : { path, line: line + 1, symbol, reason },
    );
  }

  function inspectNativeReference(node: ts.Identifier): void {
    const call = directCall(node);
    const binary = sourceText(call?.arguments[0]);
    if (
      runner &&
      node.text === nativeName &&
      call &&
      binary === "git" &&
      !hasInlineShellOption(call) &&
      enclosingFunction(call) === runner &&
      !permittedNativeLaunch
    ) {
      permittedNativeLaunch = true;
      return;
    }
    const native = bindings.get(node.text);
    let category: NativeCallCategory | undefined;
    if (call && native) {
      if (runnerExecutors.has(native) && isProcessExecPath(call.arguments[0]))
        processExecPathCount++;
      category = classifyNativeCall(native, call);
      if (!category && directExecutors.has(node.text)) return;
    }
    const symbol = call ? [node.text, binary ?? "unresolved"].join(":") : node.text;
    report(node, symbol, "native process binding used outside the single runner launch", category);
  }

  function inspect(node: ts.Node): void {
    const text = ts.isIdentifier(node) ? node.text : sourceText(node);
    if (
      text &&
      nativeModules.has(text) &&
      !(nativeName && node === nativeImport?.moduleSpecifier) &&
      !allowedImports.has(node)
    ) {
      report(node, text, "native process module outside the runner import");
    } else if (text === "getBuiltinModule") {
      report(node, text, "built-in module loader outside the runner import");
    } else if (
      sourceText(node) &&
      isRunnerOrigin(path, text) &&
      isModuleSpecifier(node) &&
      node !== runnerImportStatement?.moduleSpecifier
    ) {
      report(node, runnerName, "runner is available only as a direct named import and call");
    } else if (text === runnerName) {
      if (
        node !== runnerImport?.name &&
        node !== runner?.name &&
        !(runnerImport && ts.isIdentifier(node) && directCall(node))
      ) {
        report(node, text, "runner is available only as a direct named import and call");
      }
    } else if (ts.isIdentifier(node) && bindings.has(node.text) && !isImportBinding(node)) {
      // Even when an import's specific site is exempt, its new uses still need
      // an independent exemption. This does not follow bindings through aliases.
      inspectNativeReference(node);
    }
    ts.forEachChild(node, inspect);
  }
  inspect(file);
  if (nativeImport && nativeName && !permittedNativeLaunch) {
    report(nativeImport.moduleSpecifier, nativeName, "runner import has no matching Git launch");
  }
  return { findings, processExecPathCount };
}

function validExemption(exemption: GitSiteExemption): boolean {
  return (
    exemption.path.trim() !== "" &&
    Number.isInteger(exemption.line) &&
    exemption.line > 0 &&
    exemption.symbol.trim() !== "" &&
    exemption.reason.trim() !== "" &&
    Number.isInteger(exemption.issue) &&
    exemption.issue > 0
  );
}

export function inspectHookGitInventory(
  root: string,
  entries: readonly string[],
  sources?: ReadonlyMap<string, string>,
  exemptions: readonly GitSiteExemption[] = [],
  fileExemptions: readonly HookGitFileExemption[] = [],
): { findings: GitFinding[]; exemptionCount: number; processExecPathCount: number } {
  const { files, unresolvedLoads } = collectHookGitClosure(root, entries, sources);
  const pending = [...exemptions];
  const scans = [...files].map(([path, file]) => scanFile(path, file));
  const usedFiles = new Set<HookGitFileExemption>();
  const pendingSymbols = new Map(
    fileExemptions.map((entry) => [entry, [...(entry.offPathSymbols ?? [])]]),
  );
  const findings = scans
    .flatMap((scan) => scan.findings)
    .filter((finding) => {
      const file = fileExemptions.find(
        (entry) => entry.reason.trim() && entry.issue > 0 && isExemptHookGitSite(finding, entry),
      );
      if (file) {
        const symbols = pendingSymbols.get(file) ?? [];
        const symbol = symbols.indexOf(`${finding.category ?? "binding"}:${finding.symbol}`);
        if ((finding.category === "git" && file.allowLiteralGit !== false) || symbol >= 0) {
          usedFiles.add(file);
          if (symbol >= 0) symbols.splice(symbol, 1);
          return false;
        }
      }
      const matched = pending.findIndex(
        (entry) =>
          validExemption(entry) &&
          entry.path === finding.path &&
          entry.line === finding.line &&
          entry.symbol === finding.symbol,
      );
      if (matched === -1) return true;
      pending.splice(matched, 1);
      return false;
    });
  for (const entry of fileExemptions) {
    if (!usedFiles.has(entry)) {
      findings.push({ path: entry.path, line: 1, symbol: "git", reason: "unused file exemption" });
    }
    for (const symbol of pendingSymbols.get(entry) ?? []) {
      findings.push({ path: entry.path, line: 1, symbol, reason: "unused file exemption symbol" });
    }
  }
  for (const load of unresolvedLoads) {
    findings.push({
      path: load.path,
      line: load.line,
      symbol: load.command,
      reason: "nonliteral module load",
    });
  }
  for (const entry of pending) {
    findings.push({
      path: entry.path,
      line: entry.line,
      symbol: entry.symbol,
      reason: validExemption(entry) ? "unused site exemption" : "invalid site exemption",
    });
  }
  return {
    findings,
    exemptionCount: exemptions.length - pending.length + usedFiles.size,
    processExecPathCount: scans.reduce((sum, scan) => sum + scan.processExecPathCount, 0),
  };
}
