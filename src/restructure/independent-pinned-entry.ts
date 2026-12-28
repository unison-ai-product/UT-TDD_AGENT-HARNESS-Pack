import * as ts from "typescript";
import type { TreeEntry } from "./git-tree.ts";
import type { MoveEntry, ReportOccurrence } from "./independent-check-types.ts";
import { scanOldPaths, type UrlPolicy } from "./independent-raw-scan.ts";

const FILE = "src/github/design-protection.ts";
const PIN_FIELDS = new Set([
  "moveTablePath",
  "moveTableSha256",
  "handEditsPath",
  "handEditsSha256",
  "codemodEntryPath",
  "resolutionsSha256",
]);

interface Literal {
  start: number;
  end: number;
  value: string;
}

function propertyName(name: ts.PropertyName): string | undefined {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : undefined;
}

function validPinObject(object: ts.ObjectLiteralExpression, file: ts.SourceFile): boolean {
  const names = object.properties.map((member) =>
    ts.isPropertyAssignment(member) ? propertyName(member.name) : undefined,
  );
  if (
    names.length !== PIN_FIELDS.size ||
    names.some((name) => !name || !PIN_FIELDS.has(name)) ||
    new Set(names).size !== PIN_FIELDS.size
  )
    return false;
  return object.properties.every((member) => {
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

function activeLiteral(bytes: Buffer): Literal | null {
  const source = bytes.toString("utf8");
  const file = ts.createSourceFile(FILE, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declarations = file.statements.flatMap((statement) =>
    ts.isVariableStatement(statement)
      ? statement.declarationList.declarations.filter(
          (declaration) =>
            ts.isIdentifier(declaration.name) && declaration.name.text === "RESTRUCTURE_MOVE_PIN",
        )
      : [],
  );
  if (declarations.length !== 1) return null;
  const declaration = declarations[0];
  const statement = declaration?.parent.parent;
  if (
    !declaration ||
    (declaration.parent.flags & ts.NodeFlags.Const) === 0 ||
    !statement ||
    !ts.isVariableStatement(statement) ||
    !statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
  )
    return null;
  const initializer = declaration.initializer;
  if (
    !initializer ||
    !ts.isObjectLiteralExpression(initializer) ||
    !validPinObject(initializer, file)
  )
    return null;
  const fields = initializer.properties.filter(
    (member) => ts.isPropertyAssignment(member) && propertyName(member.name) === "codemodEntryPath",
  );
  const member = fields[0];
  if (fields.length !== 1 || !member || !ts.isPropertyAssignment(member)) return null;
  if (!ts.isStringLiteral(member.initializer)) return null;
  const literalText = member.initializer.getText(file);
  if (!literalText.startsWith('"') || !literalText.endsWith('"')) return null;
  const raw = source.slice(member.initializer.getStart(file) + 1, member.initializer.end - 1);
  if (raw !== member.initializer.text) return null;
  const start = Buffer.byteLength(source.slice(0, member.initializer.getStart(file) + 1), "utf8");
  const end = Buffer.byteLength(source.slice(0, member.initializer.end - 1), "utf8");
  return { start, end, value: member.initializer.text };
}

function movedPrefix(value: string, moves: readonly MoveEntry[]): MoveEntry | undefined {
  return moves
    .filter((move) =>
      move.kind === "file" ? value === move.from : value.startsWith(`${move.from}/`),
    )
    .sort((left, right) => Buffer.byteLength(right.from) - Buffer.byteLength(left.from))[0];
}

export function pinnedEntryReportMatches(input: {
  sourceEntry: TreeEntry;
  sourceBytes: Buffer;
  moves: readonly MoveEntry[];
  reportPins: readonly (ReportOccurrence & { kind: string; replacement: string })[];
}): boolean {
  const pin = activeLiteral(input.sourceBytes);
  const sourcePinRows = input.reportPins.filter(
    (item) => item.file === FILE && item.blob === input.sourceEntry.oid,
  );
  const candidates = sourcePinRows.filter((item) =>
    input.moves.some((move) => {
      const marker = Buffer.from(move.kind === "file" ? move.from : `${move.from}/`, "utf8");
      const startsAt = item.offset;
      const hasMarker = input.sourceBytes
        .subarray(startsAt, startsAt + marker.length)
        .equals(marker);
      return item.text === move.from && item.replacement === move.from && hasMarker;
    }),
  );
  const move = pin ? movedPrefix(pin.value, input.moves) : undefined;
  if (!pin || !move) return sourcePinRows.length === 0;
  const expected = candidates.filter(
    (item) =>
      item.offset === pin.start &&
      item.end === pin.start + Buffer.byteLength(move.from, "utf8") &&
      item.text === move.from &&
      item.kind === "excluded_pinned",
  );
  return sourcePinRows.length === 1 && candidates.length === 1 && expected.length === 1;
}

/** Independently proves the one active pin literal stayed byte-identical from source through HEAD. */
export function provePinnedEntryHit(input: {
  source: Map<string, TreeEntry>;
  head: Map<string, TreeEntry>;
  blobs: ReadonlyMap<string, Buffer>;
  moves: readonly MoveEntry[];
  reportPins: readonly (ReportOccurrence & { kind: string; replacement: string })[];
  urls: UrlPolicy;
}): { start: number; end: number; value: string } | null {
  const sourceEntry = input.source.get(FILE);
  const headEntry = input.head.get(FILE);
  const sourceBytes = sourceEntry ? input.blobs.get(sourceEntry.oid) : undefined;
  const headBytes = headEntry ? input.blobs.get(headEntry.oid) : undefined;
  if (!sourceEntry || !headEntry || !sourceBytes || !headBytes) return null;
  const sourcePin = activeLiteral(sourceBytes);
  const headPin = activeLiteral(headBytes);
  if (
    !sourcePin ||
    !headPin ||
    sourcePin.value !== headPin.value ||
    !movedPrefix(sourcePin.value, input.moves)
  )
    return null;
  const rawHits = scanOldPaths(headBytes, input.moves, input.urls);
  const raw = rawHits.filter(
    (hit) => hit.offset === headPin.start && hit.end === headPin.end && hit.text === headPin.value,
  );
  const prefix = movedPrefix(sourcePin.value, input.moves);
  const overlapping = rawHits.filter((hit) => hit.offset < headPin.end && hit.end > headPin.start);
  if (raw.length !== 1 || overlapping.length !== 1 || !prefix) return null;
  const reported = input.reportPins.filter(
    (item) =>
      item.file === FILE &&
      item.blob === sourceEntry.oid &&
      item.offset === sourcePin.start &&
      item.end === sourcePin.start + Buffer.byteLength(prefix.from, "utf8") &&
      item.text === prefix.from &&
      item.kind === "excluded_pinned" &&
      item.replacement === prefix.from,
  );
  return reported.length === 1 ? headPin : null;
}
