import { readFileSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import ts from "typescript";
import { parseHookInvocation } from "../../src/lint/hook-invocation.ts";

const hookSettingsPath = ".claude/settings.json";
const projectDirectory = /^\$(?:\{CLAUDE_PROJECT_DIR\}|CLAUDE_PROJECT_DIR)[/\\]/;
const scriptExtensions = [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs", ".tsx", ".jsx"];

export interface HookGitInvocation {
  event: string;
  matcher?: string;
  entry: string;
  args: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRepoPath(path: string): boolean {
  return path.length > 0 && !isAbsolute(path) && path !== ".." && !path.startsWith("../");
}

export function extractHookGitInvocations(settings: unknown): HookGitInvocation[] {
  if (!isRecord(settings) || !isRecord(settings.hooks)) {
    throw new Error(`${hookSettingsPath} is missing hook registration groups`);
  }
  const invocations: HookGitInvocation[] = [];
  for (const [event, groups] of Object.entries(settings.hooks)) {
    if (!Array.isArray(groups)) throw new Error(`Invalid ${event} hook registration groups`);
    for (const group of groups) {
      if (!isRecord(group) || !Array.isArray(group.hooks)) {
        throw new Error(`Invalid ${event} hook registration group`);
      }
      const matcher = typeof group.matcher === "string" ? group.matcher : undefined;
      for (const hook of group.hooks) {
        if (!isRecord(hook)) throw new Error(`Invalid ${event} hook`);
        if (hook.type !== "command") continue;
        const invocation = parseHookInvocation({ command: hook.command, args: hook.args });
        const [script = "", ...args] = invocation?.args ?? [];
        const entry = script.replace(projectDirectory, "").replaceAll("\\", "/");
        if (
          invocation?.executable !== "node" ||
          !projectDirectory.test(script) ||
          !isRepoPath(entry) ||
          !/^[\w./-]+$/.test(entry) ||
          entry.split("/").includes("..") ||
          !scriptExtensions.includes(extname(entry)) ||
          (invocation.serialization === "shell" && args.some((arg) => !/^[\w./-]+$/.test(arg)))
        ) {
          throw new Error(`Unsupported ${event} hook command in ${hookSettingsPath}: ${script}`);
        }
        invocations.push({ event, ...(matcher !== undefined && { matcher }), entry, args });
      }
    }
  }
  if (invocations.length === 0) throw new Error(`${hookSettingsPath} registers no command hooks`);
  return invocations;
}

export function readHookGitInvocations(root: string): HookGitInvocation[] {
  const settings: unknown = JSON.parse(readFileSync(join(root, hookSettingsPath), "utf8"));
  return extractHookGitInvocations(settings);
}

export function readHookGitEntries(root: string): string[] {
  return [...new Set(readHookGitInvocations(root).map(({ entry }) => entry))];
}

type ModuleLoader = "import" | "require";

interface UnresolvedModuleLoad {
  path: string;
  line: number;
  command: ModuleLoader;
}

function loadKind(node: ts.CallExpression): ModuleLoader | undefined {
  let callee: ts.Expression = node.expression;
  while (ts.isParenthesizedExpression(callee)) callee = callee.expression;
  if (callee.kind === ts.SyntaxKind.ImportKeyword) return "import";
  if (ts.isIdentifier(callee) && callee.text === "require") return "require";
  if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === "module" &&
    callee.name.text === "require"
  ) {
    return "require";
  }
  return undefined;
}

export function collectHookGitClosure(
  root: string,
  entries: readonly string[],
  sources?: ReadonlyMap<string, string>,
): { files: Map<string, ts.SourceFile>; unresolvedLoads: UnresolvedModuleLoad[] } {
  const files = new Map<string, ts.SourceFile>();
  const unresolvedLoads: UnresolvedModuleLoad[] = [];
  const pending = new Set<string>();

  function repoPath(absolute: string): string {
    const path = relative(root, absolute).replaceAll("\\", "/");
    if (!isRepoPath(path)) throw new Error(`Module path escapes hook workspace: ${absolute}`);
    return path;
  }

  function isSourceFile(path: string): boolean {
    if (sources) return sources.has(path);
    return statSync(join(root, path), { throwIfNoEntry: false })?.isFile() === true;
  }

  function addDependency(importer: string, specifier: string): void {
    if (!/^(?:\.\.?[/\\])/.test(specifier) && !isAbsolute(specifier)) return;
    const target = specifier.split(/[?#]/, 1)[0];
    const path = repoPath(resolve(root, dirname(importer), target));
    const extension = extname(path);
    if (extension === ".json" || extension === ".node") return;
    const candidates = extension
      ? [path]
      : [
          path,
          ...scriptExtensions.map((suffix) => `${path}${suffix}`),
          ...scriptExtensions.map((suffix) => `${path}/index${suffix}`),
        ];
    const source = candidates.find(isSourceFile);
    if (!source) throw new Error(`Cannot resolve local hook module ${specifier} from ${importer}`);
    pending.add(source);
  }

  for (const entry of entries) pending.add(repoPath(resolve(root, entry)));
  for (const path of pending) {
    const absolute = join(root, path);
    const source = sources ? sources.get(path) : readFileSync(absolute, "utf8");
    if (source === undefined) throw new Error(`Missing hook entry ${path}`);
    const file = ts.createSourceFile(absolute, source, ts.ScriptTarget.Latest, true);
    files.set(path, file);

    function visit(node: ts.Node): void {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const specifier = node.moduleSpecifier;
        if (specifier && ts.isStringLiteralLike(specifier)) addDependency(path, specifier.text);
      } else if (ts.isExternalModuleReference(node)) {
        if (node.expression && ts.isStringLiteralLike(node.expression)) {
          addDependency(path, node.expression.text);
        }
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        const specifier = node.argument.literal;
        if (ts.isStringLiteralLike(specifier)) addDependency(path, specifier.text);
      } else if (ts.isCallExpression(node)) {
        const command = loadKind(node);
        if (command) {
          const specifier = node.arguments[0];
          if (specifier && ts.isStringLiteralLike(specifier)) {
            addDependency(path, specifier.text);
          } else {
            const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
            unresolvedLoads.push({ path, line: line + 1, command });
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  return { files, unresolvedLoads };
}
