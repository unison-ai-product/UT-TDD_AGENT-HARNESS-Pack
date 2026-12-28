import * as ts from "typescript";
import type { GitTreeEntry } from "./reference-commit.ts";
import type { RewriteInputHit } from "./reference-rewrite.ts";

const PIN_FILE = "src/github/design-protection.ts";
const PIN_NAME = "RESTRUCTURE_MOVE_PIN";
const PIN_FIELD = "codemodEntryPath";
const PIN_FIELDS = new Set([
  "moveTablePath",
  "moveTableSha256",
  "handEditsPath",
  "handEditsSha256",
  PIN_FIELD,
  "resolutionsSha256",
]);

function propertyName(node: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(node) || ts.isStringLiteral(node)) return node.text;
  return undefined;
}

function validPinObject(initializer: ts.ObjectLiteralExpression, file: ts.SourceFile): boolean {
  const names = initializer.properties.map((member) =>
    ts.isPropertyAssignment(member) ? propertyName(member.name) : undefined,
  );
  if (
    names.length !== PIN_FIELDS.size ||
    names.some((name) => !name || !PIN_FIELDS.has(name)) ||
    new Set(names).size !== PIN_FIELDS.size
  )
    return false;
  return initializer.properties.every((member) => {
    if (!ts.isPropertyAssignment(member)) return false;
    const name = propertyName(member.name);
    if (!name) return false;
    if (name === "resolutionsSha256" && member.initializer.kind === ts.SyntaxKind.NullKeyword)
      return true;
    if (!ts.isStringLiteral(member.initializer)) return false;
    const text = member.initializer.getText(file);
    return text.startsWith('"') && text.endsWith('"');
  });
}

function pinnedLiteralSpan(
  source: string,
): { start: number; end: number; value: string } | undefined {
  const file = ts.createSourceFile(
    PIN_FILE,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const declarations = file.statements.flatMap((statement) =>
    ts.isVariableStatement(statement)
      ? statement.declarationList.declarations.filter(
          (declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === PIN_NAME,
        )
      : [],
  );
  if (declarations.length !== 1) return undefined;
  const declaration = declarations[0];
  const statement = declaration?.parent.parent;
  if (
    !declaration ||
    (declaration.parent.flags & ts.NodeFlags.Const) === 0 ||
    !statement ||
    !ts.isVariableStatement(statement) ||
    !statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
  )
    return undefined;
  const initializer = declaration.initializer;
  if (
    !initializer ||
    !ts.isObjectLiteralExpression(initializer) ||
    !validPinObject(initializer, file)
  )
    return undefined;
  const members = initializer.properties.filter(
    (member) => ts.isPropertyAssignment(member) && propertyName(member.name) === PIN_FIELD,
  );
  const member = members[0];
  if (members.length !== 1 || !member || !ts.isPropertyAssignment(member)) return undefined;
  if (!ts.isStringLiteral(member.initializer)) return undefined;
  const literalText = member.initializer.getText(file);
  if (!literalText.startsWith('"') || !literalText.endsWith('"')) return undefined;
  const raw = source.slice(member.initializer.getStart(file) + 1, member.initializer.end - 1);
  if (raw !== member.initializer.text) return undefined;
  return {
    start: member.initializer.getStart(file) + 1,
    end: member.initializer.end - 1,
    value: member.initializer.text,
  };
}

/** Mark scanner hits inside the active pin's literal as excluded from rewrite planning. */
export function excludePinnedCodemodEntryHits(input: {
  entries: readonly GitTreeEntry[];
  blobs: ReadonlyMap<string, Buffer>;
  hits: readonly RewriteInputHit[];
}): { hits: readonly RewriteInputHit[]; excludedCount: number } {
  const pin = input.entries.find((entry) => entry.path === PIN_FILE);
  const bytes = pin ? input.blobs.get(pin.oid) : undefined;
  if (!pin || !bytes) return { hits: input.hits, excludedCount: 0 };
  const source = bytes.toString("utf8");
  const span = pinnedLiteralSpan(source);
  if (!span) return { hits: input.hits, excludedCount: 0 };
  const start = Buffer.byteLength(source.slice(0, span.start), "utf8");
  const end = Buffer.byteLength(source.slice(0, span.end), "utf8");
  const overlapping = input.hits.filter(
    (hit) => hit.file === PIN_FILE && hit.blob === pin.oid && hit.offset < end && hit.end > start,
  );
  if (overlapping.length !== 1) return { hits: input.hits, excludedCount: 0 };
  const candidate = overlapping[0];
  if (
    !candidate ||
    candidate.offset !== start ||
    candidate.text !== candidate.from ||
    candidate.end !== start + Buffer.byteLength(candidate.from, "utf8") ||
    !(span.value === candidate.from || span.value.startsWith(`${candidate.from}/`)) ||
    candidate.end > end
  )
    return { hits: input.hits, excludedCount: 0 };
  return {
    hits: input.hits.map((hit) => (hit === candidate ? { ...hit, kind: "excluded_pinned" } : hit)),
    excludedCount: 1,
  };
}
