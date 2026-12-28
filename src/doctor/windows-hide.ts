import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize, posix, resolve } from "node:path";
import ts from "typescript";
import { isHarnessSourceCheckout } from "../git/hooks-path.ts";
import type { LintResult } from "../lint/lint-result.ts";
import { TARGET_PLACEMENT_ROWS } from "../schema/file-placement-table.ts";
import { toLogicalPath } from "../shared/logical-roots.ts";
import { listScopeFiles, logicalName } from "../shared/logical-scan.ts";

export type WindowsHideSource = { path: string; content: string };
export type WindowsHideInput = {
  sources: WindowsHideSource[];
  entries: string[];
  /** 本体の checkout なら真。移動先の path を論理名で分類する。 */
  harness?: boolean;
};
export type WindowsHideResult = { ok: boolean; messages: string[] };

const WRAPPER_PATH = "src/runtime/windows-hide.ts";
const STATIC_ENTRIES = ["src/cli.ts"];
const SOURCE_EXTENSIONS = new Set([".ts", ".mts", ".mjs", ".cjs", ".js"]);
const SOURCE_FILE = /\.(?:ts|mts|mjs|cjs|js)$/;
const SCAN_ROOTS = ["src", "dev/scripts", ".claude/hooks", "dev/tests"];
// config の名前は、再編の変換で置き場が付いても file 名だけを使う。
const VITEST_CONFIG = posix.basename("vitest.config.ts");

// 移動先は配置表の file の行から引く。
const MOVED_VITEST_CONFIG = TARGET_PLACEMENT_ROWS.find(
  (row) => row.form !== "layer-files" && row.source === VITEST_CONFIG,
)?.target;

/** 本体は旧・新のうち実在する config を読む。両方にあれば例外。導入先は論理名だけ。 */
function vitestConfigPath(repoRoot: string): string {
  if (!isHarnessSourceCheckout(repoRoot) || !MOVED_VITEST_CONFIG) return VITEST_CONFIG;
  const existing = [VITEST_CONFIG, MOVED_VITEST_CONFIG].filter((path) =>
    existsSync(join(repoRoot, path)),
  );
  if (existing.length > 1) throw new Error(`logical_root_ambiguous: ${existing.join(", ")}`);
  return existing[0] ?? VITEST_CONFIG;
}

const isVitestConfig = (path: string, harness: boolean): boolean =>
  slash(path) === VITEST_CONFIG || (harness && slash(path) === MOVED_VITEST_CONFIG);

function slash(path: string): string {
  return path.replaceAll("\\", "/");
}

function isSourcePath(path: string, harness: boolean): boolean {
  const normalized = slash(path);
  const logical = toLogicalPath(normalized, harness);
  return (
    SCAN_ROOTS.some((root) => logical.startsWith(`${logicalName(root)}/`)) &&
    SOURCE_EXTENSIONS.has(normalized.slice(normalized.lastIndexOf(".")))
  );
}

function sourceFile(source: WindowsHideSource): ts.SourceFile {
  return ts.createSourceFile(source.path, source.content, ts.ScriptTarget.Latest, true);
}

function importPath(importDeclaration: ts.ImportDeclaration): string | undefined {
  return ts.isStringLiteral(importDeclaration.moduleSpecifier)
    ? importDeclaration.moduleSpecifier.text
    : undefined;
}

function resolvesToWrapper(entryPath: string, specifier: string): boolean {
  const resolved = slash(normalize(join(dirname(entryPath), specifier)));
  return resolved === WRAPPER_PATH || resolved === WRAPPER_PATH.replace(/\.ts$/, "");
}

function hasLeadingWrapperImport(source: WindowsHideSource): boolean {
  const file = sourceFile(source);
  const imports = file.statements.filter(ts.isImportDeclaration);
  const firstImport = imports[0];
  return Boolean(
    firstImport &&
      firstImport === file.statements.find(ts.isImportDeclaration) &&
      firstImport.importClause === undefined &&
      importPath(firstImport) !== undefined &&
      resolvesToWrapper(source.path, importPath(firstImport) as string),
  );
}

function setupEntries(source: WindowsHideSource | undefined): string[] {
  if (!source) return [];
  const file = sourceFile(source);
  const entries: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "setupFiles" &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      for (const element of node.initializer.elements) {
        if (ts.isStringLiteralLike(element)) entries.push(slash(element.text.replace(/^\.\//, "")));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return entries;
}

function importsChildProcess(source: WindowsHideSource): boolean {
  const file = sourceFile(source);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      /^(?:node:)?child_process$/.test(node.moduleSpecifier.text)
    ) {
      found = true;
    }
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require")) &&
      node.arguments.length > 0 &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      /^(?:node:)?child_process$/.test(node.arguments[0].text)
    ) {
      found = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

function windowsHideFalseLines(source: WindowsHideSource): { line: number; explained: boolean }[] {
  const file = sourceFile(source);
  const findings: { line: number; explained: boolean }[] = [];
  const commentsByLine = new Map<number, string[]>();
  const commentRanges = new Map<number, ts.CommentRange>();
  const collectCommentRanges = (node: ts.Node): void => {
    for (const range of [
      ...(ts.getLeadingCommentRanges(source.content, node.getFullStart()) ?? []),
      ...(ts.getTrailingCommentRanges(source.content, node.end) ?? []),
    ]) {
      if (range.kind === ts.SyntaxKind.SingleLineCommentTrivia) {
        commentRanges.set(range.pos, range);
      }
    }
    ts.forEachChild(node, collectCommentRanges);
  };
  collectCommentRanges(file);
  for (const range of commentRanges.values()) {
    const line = file.getLineAndCharacterOfPosition(range.pos).line;
    const comments = commentsByLine.get(line) ?? [];
    comments.push(source.content.slice(range.pos, range.end));
    commentsByLine.set(line, comments);
  }
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node) &&
      ((ts.isIdentifier(node.name) && node.name.text === "windowsHide") ||
        (ts.isStringLiteral(node.name) && node.name.text === "windowsHide")) &&
      node.initializer.kind === ts.SyntaxKind.FalseKeyword
    ) {
      const line = file.getLineAndCharacterOfPosition(node.name.getStart(file)).line;
      const hasReason = [line, line - 1].some((commentLine) =>
        (commentsByLine.get(commentLine) ?? []).some((comment) =>
          /^\/\/\s*windows-hide:\s*\S/.test(comment),
        ),
      );
      findings.push({ line: line + 1, explained: hasReason });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return findings;
}

export function analyzeWindowsHide(input: WindowsHideInput): WindowsHideResult {
  const harness = input.harness === true;
  const sources = input.sources.filter((source) => isSourcePath(source.path, harness));
  const byPath = new Map(sources.map((source) => [slash(source.path), source]));
  const config = input.sources.find((source) => isVitestConfig(source.path, harness));
  const messages: string[] = [];
  const configuredSetupEntries = setupEntries(config);
  const entries = [...new Set([...STATIC_ENTRIES, ...input.entries, ...configuredSetupEntries])]
    .map(slash)
    .sort();

  if (config && configuredSetupEntries.length === 0) {
    messages.push(
      `${slash(config.path)}:1: windows-hide-entry-missing: test setupFiles must include a wrapper entry`,
    );
  }

  if (!byPath.has(WRAPPER_PATH)) {
    messages.push(`${WRAPPER_PATH}:1: windows-hide-entry-missing: wrapper source is absent`);
  }
  for (const entry of entries) {
    const source = byPath.get(entry);
    if (!source || !hasLeadingWrapperImport(source)) {
      messages.push(
        `${entry}:1: windows-hide-entry-missing: first import must load ${WRAPPER_PATH}`,
      );
    }
  }

  let falseCount = 0;
  for (const source of sources) {
    for (const finding of windowsHideFalseLines(source)) {
      falseCount += 1;
      if (!finding.explained) {
        messages.push(
          `${slash(source.path)}:${finding.line}: windows-hide-false-unexplained: add a non-empty // windows-hide: reason`,
        );
      }
    }
  }
  messages.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  const violations = messages.length;
  messages.push(
    `checked=${sources.length} entries=${entries.length} falses=${falseCount} violations=${violations}`,
  );
  return { ok: violations === 0, messages };
}

export function loadWindowsHideInput(repoRoot: string): WindowsHideInput {
  const harness = isHarnessSourceCheckout(repoRoot);
  const config = vitestConfigPath(repoRoot);
  const paths = [
    ...STATIC_ENTRIES,
    ...SCAN_ROOTS.flatMap((scope) => listScopeFiles(repoRoot, scope, SOURCE_FILE)),
    config,
  ];
  const uniquePaths = [...new Set(paths)].sort();
  const sources = uniquePaths.flatMap((path) => {
    try {
      return [{ path, content: readFileSync(resolve(repoRoot, path), "utf8") }];
    } catch {
      return [];
    }
  });
  const byPath = new Map(sources.map((source) => [source.path, source]));
  const hookEntries = sources
    .filter((source) => source.path.startsWith(".claude/hooks/"))
    .map((source) => source.path);
  const scriptsDir = logicalName("dev/scripts/");
  const acceptance = logicalName("dev/scripts/pack-canary-acceptance.mjs");
  const scriptEntries = sources
    .filter((source) => {
      const logical = toLogicalPath(source.path, harness);
      return (
        logical.startsWith(scriptsDir) && logical !== acceptance && importsChildProcess(source)
      );
    })
    .map((source) => source.path);
  return {
    harness,
    sources,
    entries: [
      ...STATIC_ENTRIES,
      ...hookEntries,
      ...scriptEntries,
      ...setupEntries(byPath.get(config)),
    ],
  };
}

export function checkWindowsHide(repoRoot: string): LintResult {
  try {
    const result = analyzeWindowsHide(loadWindowsHideInput(repoRoot));
    return { ok: result.ok, messages: result.messages };
  } catch (error) {
    return {
      ok: false,
      messages: [`windows-hide - violation: required source could not be read (${String(error)})`],
    };
  }
}
