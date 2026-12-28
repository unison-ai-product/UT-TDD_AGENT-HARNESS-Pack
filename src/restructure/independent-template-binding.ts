import ts from "typescript";
import type { TreeEntry } from "./git-tree.ts";
import { blobsByOid, destinationOf } from "./independent-check-inputs.ts";
import type { MoveEntry } from "./independent-check-types.ts";

const TEST_DIRECTORY = ["te", "sts"].join("");
const DESIGNATION_TEXT = `/${TEST_DIRECTORY}/`;
const DESIGNATION = Buffer.from(DESIGNATION_TEXT, "utf8");
const REQUIRED = [
  { path: ["docs", "templates", "github", "team", "CODEOWNERS"].join("/"), kind: "owners" },
  { path: ["src", "setup", "templates.ts"].join("/"), kind: "template" },
] as const;

export interface TemplateBindingOccurrence {
  readonly file: string;
  readonly offset: number;
  readonly end: number;
}

export interface TemplateBindingResult {
  readonly active: boolean;
  readonly valid: boolean;
  readonly occurrences: readonly TemplateBindingOccurrence[];
}

function destination(path: string, moves: readonly MoveEntry[]): string | undefined {
  const matching = moves.filter(
    (move) => path === move.from || (move.kind === "dir" && path.startsWith(`${move.from}/`)),
  );
  if (matching.length === 0) return path;
  const longest = Math.max(...matching.map((move) => Buffer.byteLength(move.from, "utf8")));
  const best = matching.filter((move) => Buffer.byteLength(move.from, "utf8") === longest);
  const move = best[0];
  if (best.length !== 1 || !move) return undefined;
  return destinationOf(path, moves);
}

function offsets(bytes: Buffer, needle: Buffer): number[] {
  const found: number[] = [];
  for (let at = bytes.indexOf(needle); at >= 0; at = bytes.indexOf(needle, at + needle.length))
    found.push(at);
  return found;
}

function lines(
  bytes: Buffer,
): { readonly start: number; readonly end: number; readonly text: string }[] {
  const result: { start: number; end: number; text: string }[] = [];
  let start = 0;
  while (start <= bytes.length) {
    const newline = bytes.indexOf(0x0a, start);
    const end = newline < 0 ? bytes.length : newline;
    const textEnd = end > start && bytes[end - 1] === 0x0d ? end - 1 : end;
    result.push({ start, end: textEnd, text: bytes.subarray(start, textEnd).toString("utf8") });
    if (newline < 0) break;
    start = newline + 1;
  }
  return result;
}

function designation(
  bytes: Buffer,
  kind: (typeof REQUIRED)[number]["kind"],
): { readonly offset: number; readonly line: Buffer } | undefined {
  const found = offsets(bytes, DESIGNATION);
  if (found.length !== 1) return undefined;
  const at = found[0];
  if (at === undefined) return undefined;
  const rows = lines(bytes);
  const row = rows.find((entry) => at >= entry.start && at < entry.end);
  if (!row) return undefined;
  if (kind === "owners") {
    const ownersLine = new RegExp(`^${DESIGNATION_TEXT}[\\t ]+\\{\\{QA_TEAM\\}\\}$`);
    if (!ownersLine.test(row.text)) return undefined;
    return { offset: at, line: bytes.subarray(row.start, row.end) };
  }

  const sourceText = bytes.toString("utf8");
  const source = ts.createSourceFile("templates.ts", sourceText, ts.ScriptTarget.Latest, true);
  const diagnostics = (source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] })
    .parseDiagnostics;
  if (diagnostics.length > 0) return undefined;
  const matchingObjects = source.statements.flatMap((statement) => {
    if (!ts.isVariableStatement(statement)) return [];
    return statement.declarationList.declarations.flatMap((declaration) =>
      ts.isIdentifier(declaration.name) &&
      declaration.name.text === "BUILTIN_GITHUB_TEMPLATES" &&
      declaration.initializer &&
      ts.isObjectLiteralExpression(declaration.initializer)
        ? [declaration.initializer]
        : [],
    );
  });
  if (matchingObjects.length !== 1) return undefined;
  const properties = matchingObjects[0]?.properties.filter(
    (property) =>
      ts.isPropertyAssignment(property) &&
      ts.isStringLiteral(property.name) &&
      property.name.text === "team/CODEOWNERS",
  );
  if (properties?.length !== 1) return undefined;
  const property = properties[0];
  if (!property || !ts.isPropertyAssignment(property)) return undefined;
  const initializer = property.initializer;
  const array = ts.isArrayLiteralExpression(initializer)
    ? initializer
    : ts.isCallExpression(initializer) &&
        ts.isPropertyAccessExpression(initializer.expression) &&
        initializer.expression.name.text === "join" &&
        ts.isArrayLiteralExpression(initializer.expression.expression)
      ? initializer.expression.expression
      : undefined;
  if (!array) return undefined;
  const expected = `${DESIGNATION_TEXT} {{QA_TEAM}}`;
  const elements = array.elements.filter(
    (element) => ts.isStringLiteral(element) && element.text === expected,
  );
  if (elements.length !== 1) return undefined;
  const element = elements[0];
  if (!element || !ts.isStringLiteral(element) || sourceText[element.getStart(source)] !== '"')
    return undefined;
  const byteOffset = Buffer.byteLength(sourceText.slice(0, element.getStart(source) + 1), "utf8");
  if (byteOffset !== at) return undefined;
  return { offset: at, line: bytes.subarray(row.start, row.end) };
}

/** Independently bind the two frozen template rows across T0, effective source, and exact H. */
export function bindTemplateDesignations(input: {
  readonly dir: string;
  readonly t0: ReadonlyMap<string, TreeEntry>;
  readonly source: ReadonlyMap<string, TreeEntry>;
  readonly head: ReadonlyMap<string, TreeEntry>;
  readonly moves: readonly MoveEntry[];
}): TemplateBindingResult {
  const headPaths = REQUIRED.map((target) => destination(target.path, input.moves));
  const present = REQUIRED.some((target, index) => {
    const headPath = headPaths[index];
    return (
      input.t0.has(target.path) ||
      input.source.has(target.path) ||
      input.head.has(target.path) ||
      (headPath !== undefined && input.head.has(headPath))
    );
  });
  if (!present) return { active: false, valid: true, occurrences: [] };

  const oids = REQUIRED.flatMap((target, index) => {
    const headPath = headPaths[index];
    const entries = [input.t0.get(target.path), input.source.get(target.path)];
    if (headPath !== undefined) entries.push(input.head.get(headPath));
    return entries.flatMap((entry) => (entry?.type === "blob" ? [entry.oid] : []));
  });
  const blobs = blobsByOid(input.dir, oids);
  const occurrences: TemplateBindingOccurrence[] = [];
  let valid = true;
  for (let index = 0; index < REQUIRED.length; index += 1) {
    const target = REQUIRED[index];
    const headPath = headPaths[index];
    if (!target || headPath === undefined) {
      valid = false;
      continue;
    }
    const trees = [
      [input.t0.get(target.path), target.path],
      [input.source.get(target.path), target.path],
      [input.head.get(headPath), headPath],
    ] as const;
    const designated: { readonly path: string; readonly offset: number; readonly line: Buffer }[] =
      [];
    for (const [entry, path] of trees) {
      if (!entry || entry.type !== "blob") {
        valid = false;
        continue;
      }
      const bytes = blobs.get(entry.oid);
      const row = bytes ? designation(bytes, target.kind) : undefined;
      if (!bytes || !row) {
        valid = false;
        continue;
      }
      designated.push({ path, offset: row.offset, line: row.line });
    }
    if (
      designated.length !== 3 ||
      designated.some((row) => !row.line.equals(designated[0]?.line ?? Buffer.alloc(0)))
    ) {
      valid = false;
    }
    const headEntry = input.head.get(headPath);
    const headBytes = headEntry?.type === "blob" ? blobs.get(headEntry.oid) : undefined;
    const headRow = headBytes ? designation(headBytes, target.kind) : undefined;
    if (headRow) {
      occurrences.push({
        file: headPath,
        offset: headRow.offset + 1,
        end: headRow.offset + DESIGNATION.length,
      });
    }
  }
  return { active: true, valid, occurrences: valid ? occurrences : [] };
}
