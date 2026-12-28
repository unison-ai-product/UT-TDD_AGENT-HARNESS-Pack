import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { dualRootDirs } from "../../src/shared/dual-root-docs.ts";

// team run 退役 (#1119 群4) の判定。L6 `team-run-retirement.md` §5 の契約シグネチャ。
// `schema/team.ts` から消えた export 名と、消えたファイルへの参照だけを判定する。

export const RETIRED_SCHEMA_EXPORTS = Object.freeze([
  "teamDefinitionSchema",
  "teamMemberSchema",
  "serializationReasonSchema",
  "mustSerialize",
  "VALID_TEAM_STRATEGIES",
  "MAX_TEAM_PARALLEL",
]);
const RETIRED_FILES = Object.freeze(["src/team/run.ts", "src/team/run-policy.ts"]);
const RETIRED_COMMAND = /ut-tdd\s+team\s+run\b/;

function walk(root: string, dir: string, accept: (path: string) => boolean): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      out.push(...walk(root, path, accept));
    } else if (entry.isFile() && accept(path)) out.push(path);
  }
  return out;
}

function importedModules(path: string, text: string): { specifier: string; names: string[] }[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.ES2022, true);
  const found: { specifier: string; names: string[] }[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      const names: string[] = [];
      const clause = ts.isImportDeclaration(node)
        ? node.importClause?.namedBindings
        : node.exportClause;
      if (clause && (ts.isNamedImports(clause) || ts.isNamedExports(clause))) {
        for (const element of clause.elements)
          names.push((element.propertyName ?? element.name).text);
      }
      found.push({ specifier: node.moduleSpecifier.text, names });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function resolvesTo(importer: string, specifier: string, target: string): boolean {
  if (!specifier.startsWith(".")) return false;
  const dir = importer.slice(0, importer.lastIndexOf("/"));
  const parts = `${dir}/${specifier}`.split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (part === "..") stack.pop();
    else if (part !== ".") stack.push(part);
  }
  return stack.join("/") === target;
}

function declaredNames(text: string): Set<string> {
  const source = ts.createSourceFile("schema/team.ts", text, ts.ScriptTarget.ES2022, true);
  const names = new Set<string>();
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
      }
    } else if (ts.isFunctionDeclaration(statement) && statement.name)
      names.add(statement.name.text);
    else if (
      ts.isExportDeclaration(statement) &&
      ts.isNamedExports(statement.exportClause ?? ({} as never))
    ) {
      for (const element of (statement.exportClause as ts.NamedExports).elements)
        names.add(element.name.text);
    }
  }
  return names;
}

export function assertTeamRunRetired(repoRoot: string): {
  unknownSubcommand: boolean;
  danglingRefs: number;
  leftoverExports: string[];
} {
  const run = spawnSync("node", [join(repoRoot, "src/cli.ts"), "team", "run", "--execute"], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
  });
  const unknownSubcommand =
    run.status !== 0 && run.status !== null && run.stderr.includes("unknown command 'run'");

  let danglingRefs = RETIRED_FILES.filter((file) => existsSync(join(repoRoot, file))).length;
  for (const file of walk(repoRoot, "src", (path) => path.endsWith(".ts"))) {
    const text = readFileSync(join(repoRoot, file), "utf8");
    for (const { specifier, names } of importedModules(file, text)) {
      if (RETIRED_FILES.some((target) => resolvesTo(file, specifier, target))) danglingRefs++;
      else if (resolvesTo(file, specifier, "src/schema/team.ts")) {
        danglingRefs += names.filter((name) => RETIRED_SCHEMA_EXPORTS.includes(name)).length;
      }
    }
  }

  const schemaPath = join(repoRoot, "src/schema/team.ts");
  const declared = existsSync(schemaPath)
    ? declaredNames(readFileSync(schemaPath, "utf8"))
    : new Set();
  const leftoverExports = RETIRED_SCHEMA_EXPORTS.filter((name) => declared.has(name));
  return { unknownSubcommand, danglingRefs, leftoverExports };
}

/**
 * 既定の走査 root。文書は旧配置と移動後 (dualRootDirs)、skills と templates は旧配置と移動先
 * (`product/parts`) の両方を見る。無い root は飛ばす (#2876)。
 */
export const RETIRED_USAGE_ROOTS: readonly string[] = [
  ...dualRootDirs("docs"),
  "skills",
  "product/parts",
];

/** `roots` 配下の text file から退役した `ut-tdd team run` の使用記述を数える。除外は path 完全一致だけ。 */
export function scanRetiredUsage(
  repoRoot: string,
  allowedPaths: readonly string[],
  roots: readonly string[] = RETIRED_USAGE_ROOTS,
): { violations: string[] } {
  const allowed = new Set(allowedPaths);
  const violations: string[] = [];
  for (const root of roots) {
    if (!existsSync(join(repoRoot, root)) || !statSync(join(repoRoot, root)).isDirectory())
      continue;
    for (const file of walk(repoRoot, root, (path) => /\.(md|ya?ml|json|txt)$/i.test(path))) {
      const path = relative(repoRoot, join(repoRoot, file)).replaceAll("\\", "/");
      if (allowed.has(path)) continue;
      if (RETIRED_COMMAND.test(readFileSync(join(repoRoot, file), "utf8"))) violations.push(path);
    }
  }
  return { violations: violations.sort() };
}
