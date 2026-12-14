import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { type MoveTableMove, validateMoveTable } from "../restructure/move-table-validation.ts";
import type {
  RestructureMovePin,
  TreeEntry,
  TreeMap,
} from "./design-protection-restructure-move.ts";
import { decodeUtf8, type GitCommandPort, requirePath } from "./git-diff.ts";

type Move = MoveTableMove;
const PIN_HEADER =
  "| moveTablePath | moveTableSha256 | handEditsPath | handEditsSha256 | codemodEntryPath | resolutionsSha256 | 用途 |";
const PIN_SEPARATOR = "|---|---|---|---|---|---|---|";
const RP_HEADER = "| 版 (表の file) | digest (git blob の sha256) | `base_commit` | 用途 | 凍結 |";
const RP_SEPARATOR = "|---|---|---|---|---|";
export const BOOKKEEPING_PATHS = [
  "docs/design/harness/L4-basic-design/repository-placement.md",
  "docs/design/harness/L6-function-design/design-protection-restructure-move.md",
  "src/github/design-protection.ts",
] as const;

export function allowedRestructurePins(l6Text: string): RestructureMovePin[] | null {
  const lines = l6Text.split(/\r?\n/);
  const markers = lines.flatMap((line, index) =>
    /^許可した pin の一覧 \(\d+ 行\):$/.test(line.trim()) ? [index] : [],
  );
  if (markers.length !== 1) return null;
  const marker = markers[0];
  if (marker === undefined) return null;
  const headers = lines.flatMap((line, index) => (line.trim() === PIN_HEADER ? [index] : []));
  if (headers.length !== 1) return null;
  const header = headers[0];
  if (header === undefined || header <= marker || lines[header + 1]?.trim() !== PIN_SEPARATOR)
    return null;
  const rows: string[] = [];
  for (let index = header + 2; index < lines.length; index += 1) {
    const line = lines[index]?.trim() ?? "";
    if (!line.startsWith("|")) break;
    rows.push(line);
  }
  if (rows.length > 1) return null;
  const markerCount = /許可した pin の一覧 \((\d+) 行\):/.exec(lines[marker] ?? "");
  if (!markerCount || Number(markerCount[1]) !== rows.length) return null;
  if (!rows.length) return [];
  const fields = rows[0]
    ?.split("|")
    .slice(1, -1)
    .map((field) => field.trim());
  if (!fields || fields.length !== 7 || fields.some((field) => !field)) return null;
  const [
    moveTablePath,
    moveTableSha256,
    handEditsPath,
    handEditsSha256,
    codemodEntryPath,
    resolutionsSha256,
  ] = fields;
  if (
    !moveTablePath ||
    !handEditsPath ||
    !codemodEntryPath ||
    !/^[0-9a-f]{64}$/.test(moveTableSha256 ?? "") ||
    !/^[0-9a-f]{64}$/.test(handEditsSha256 ?? "") ||
    (resolutionsSha256 !== "null" && !/^[0-9a-f]{64}$/.test(resolutionsSha256 ?? ""))
  )
    return null;
  return [
    {
      moveTablePath,
      moveTableSha256,
      handEditsPath,
      handEditsSha256,
      codemodEntryPath,
      resolutionsSha256: resolutionsSha256 === "null" ? null : resolutionsSha256,
    },
  ];
}

export function pinsEqual(left: RestructureMovePin, right: RestructureMovePin): boolean {
  return (
    left.moveTablePath === right.moveTablePath &&
    left.moveTableSha256 === right.moveTableSha256 &&
    left.handEditsPath === right.handEditsPath &&
    left.handEditsSha256 === right.handEditsSha256 &&
    left.codemodEntryPath === right.codemodEntryPath &&
    left.resolutionsSha256 === right.resolutionsSha256
  );
}

export function parseLiteralRestructurePin(
  source: string,
): { valid: true; pin: RestructureMovePin | null } | null {
  const declarationCount = [...source.matchAll(/\b(?:export\s+)?const\s+RESTRUCTURE_MOVE_PIN\b/g)]
    .length;
  if (declarationCount !== 1) return null;
  const declarations = [
    ...source.matchAll(/\bRESTRUCTURE_MOVE_PIN\s*:[^=;]+?=\s*(null|\{[^{}]*\})\s*;/g),
  ];
  if (declarations.length !== 1) return null;
  if (declarations[0]?.[1] === "null") return { valid: true, pin: null };
  const literal = declarations[0]?.[1];
  if (!literal) return null;
  const fields: Record<string, string | null> = {};
  const body = literal.slice(1, -1);
  const fieldPattern =
    /(?:\b(moveTablePath|moveTableSha256|handEditsPath|handEditsSha256|codemodEntryPath|resolutionsSha256)|"(moveTablePath|moveTableSha256|handEditsPath|handEditsSha256|codemodEntryPath|resolutionsSha256)")\s*:\s*("(?:[^"\\]|\\.)*"|null)\s*,?/g;
  let cursor = 0;
  for (const match of body.matchAll(fieldPattern)) {
    const gap = body.slice(cursor, match.index).trim();
    if (gap && gap !== ",") return null;
    const key = match[1] ?? match[2];
    const value = match[3];
    if (!key || value === undefined || Object.hasOwn(fields, key)) return null;
    fields[key] = value === "null" ? null : JSON.parse(value);
    cursor = (match.index ?? 0) + match[0].length;
  }
  if (body.slice(cursor).trim()) return null;
  const expected = [
    "codemodEntryPath",
    "handEditsPath",
    "handEditsSha256",
    "moveTablePath",
    "moveTableSha256",
    "resolutionsSha256",
  ];
  if (Object.keys(fields).sort().join(",") !== expected.sort().join(",")) return null;
  if (
    [
      "moveTablePath",
      "moveTableSha256",
      "handEditsPath",
      "handEditsSha256",
      "codemodEntryPath",
    ].some((key) => typeof fields[key] !== "string")
  )
    return null;
  const resolutionsSha256 = fields.resolutionsSha256;
  if (resolutionsSha256 !== null && typeof resolutionsSha256 !== "string") return null;
  return {
    valid: true,
    pin: {
      moveTablePath: fields.moveTablePath as string,
      moveTableSha256: fields.moveTableSha256 as string,
      handEditsPath: fields.handEditsPath as string,
      handEditsSha256: fields.handEditsSha256 as string,
      codemodEntryPath: fields.codemodEntryPath as string,
      resolutionsSha256: resolutionsSha256 as string | null,
    },
  };
}

export function currentRpDigests(source: string, tablePath: string, baseCommit: string): string[] {
  const sections = source.split("**凍結した表の一覧**");
  if (sections.length !== 2) return [];
  const section = sections[1];
  if (!section) return [];
  const lines = section.split(/\r?\n/);
  const headers = lines.flatMap((line, index) => (line.trim() === RP_HEADER ? [index] : []));
  if (headers.length !== 1) return [];
  const header = headers[0];
  if (header === undefined || lines[header + 1]?.trim() !== RP_SEPARATOR) return [];
  const rows: string[] = [];
  for (let index = header + 2; index < lines.length; index += 1) {
    const line = lines[index]?.trim() ?? "";
    if (!line.startsWith("|")) break;
    rows.push(line);
  }
  return rows.flatMap((line) => {
    if (/superseded/i.test(line)) return [];
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cells.length !== 5) return [];
    const path = cells[0]?.replace(/^`|`$/g, "");
    const digest = cells[1]?.replace(/^`|`$/g, "");
    const rowBase = cells[2]?.replace(/^`|`$/g, "");
    if (path !== tablePath || rowBase !== baseCommit || !digest || !/^[0-9a-f]{64}$/.test(digest))
      return [];
    return [digest];
  });
}

export function validatePinnedSources(input: {
  pin: RestructureMovePin;
  moveSha: string;
  baseCommit: string;
  pinSource: string;
  l6Source: string;
  rpSource: string;
}): string | null {
  const literalPin = parseLiteralRestructurePin(input.pinSource);
  if (!literalPin?.pin || !pinsEqual(literalPin.pin, input.pin))
    return "B RESTRUCTURE_MOVE_PIN literal differs from the requested pin";
  const allowedPins = allowedRestructurePins(input.l6Source);
  if (
    !allowedPins ||
    allowedPins.length !== 1 ||
    !allowedPins[0] ||
    !pinsEqual(allowedPins[0], input.pin)
  )
    return "L6 allowed pin row is missing, duplicated, malformed, or differs from B pin";
  const currentDigests = currentRpDigests(
    input.rpSource,
    input.pin.moveTablePath,
    input.baseCommit,
  );
  if (currentDigests.length !== 1 || currentDigests[0] !== input.moveSha)
    return "RP current row for pinned moveTablePath and base_commit is missing, duplicated, or has a different digest";
  return null;
}
const GATE_MODULES = [
  "src/github/design-protection.ts",
  "src/github/design-protection-restructure-move.ts",
  "src/github/design-protection-restructure-expected-tree.ts",
  "src/github/design-protection-restructure-inputs.ts",
  "src/github/design-protection-restructure-codemod.ts",
  "src/github/git-diff.ts",
  "src/github/restructure-codemod-node.ts",
  "src/git/system-command.ts",
  "src/cli.ts",
  ".github/workflows/harness-check.yml",
  "package.json",
  "package-lock.json",
] as const;
const REASON_ORDER = [
  "restructure-input-missing",
  "restructure-table-missing",
  "restructure-digest-mismatch",
  "restructure-hand-edits-missing",
  "restructure-hand-edits-invalid",
  "restructure-codemod-failed",
  "restructure-base-advanced",
  "restructure-protected-mismatch",
  "restructure-gate-modified",
  "restructure-outside-mismatch",
  "restructure-hand-edit-unused",
];

export function readTree(git: GitCommandPort, ref: string): Map<string, TreeEntry> {
  const bytes = git.run(["ls-tree", "-r", "-z", "--full-tree", ref]);
  const fields = splitBytes(bytes);
  const entries = new Map<string, TreeEntry>();
  for (const field of fields) {
    const tab = field.indexOf("\t");
    if (tab < 0) throw new Error("malformed ls-tree entry");
    const [mode, type, oid] = field.slice(0, tab).split(" ");
    const path = requirePath(field.slice(tab + 1));
    if (!mode || !type || !oid || !/^[0-9a-f]{40}$/.test(oid))
      throw new Error("malformed ls-tree entry");
    entries.set(path, { mode, type, oid, path, pathBytes: Buffer.from(path) });
  }
  return entries;
}

function splitBytes(bytes: Uint8Array): string[] {
  if (bytes.length === 0) return [];
  if (bytes.at(-1) !== 0) throw new Error("ls-tree output is not NUL terminated");
  const fields: string[] = [];
  let start = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] !== 0) continue;
    fields.push(decodeUtf8(bytes.subarray(start, index)));
    start = index + 1;
  }
  return fields;
}

export function readBlob(git: GitCommandPort, oid: string): Uint8Array {
  return git.run(["cat-file", "blob", oid]);
}

export function parseMoves(bytes: Uint8Array, path: string, t0Entries: TreeEntry[]): Move[] {
  const table = parseJsonObject(bytes, "move table");
  if (
    Object.keys(table).sort().join(",") !== "base_commit,moves,schema_version" ||
    table.schema_version !== 1 ||
    typeof table.base_commit !== "string" ||
    !Array.isArray(table.moves)
  ) {
    throw new Error("move table schema is invalid");
  }
  if (!path.startsWith("docs/governance/candidates/v4-roadmap/migration/"))
    throw new Error("move table path is outside RP §4.1");
  const moves = table.moves as Move[];
  if (
    moves.some(
      (move) =>
        !move ||
        typeof move !== "object" ||
        Object.keys(move).sort().join(",") !== "from,kind,to" ||
        typeof move.from !== "string" ||
        typeof move.to !== "string" ||
        (move.kind !== "file" && move.kind !== "dir"),
    )
  )
    throw new Error("move table entries are invalid");
  if (!/^[0-9a-f]{40}$/.test(table.base_commit))
    throw new Error("move table base_commit is invalid");
  const violations = validateMoveTable({
    baseCommit: table.base_commit,
    moves,
    tree: t0Entries,
    moveTablePath: path,
  });
  if (violations.length > 0)
    throw new Error(
      `move table violates RP §4.1 rules ${[...new Set(violations.map((v) => v.rule))].join(",")}`,
    );
  return moves;
}

export function movesBaseCommit(bytes: Uint8Array): string | undefined {
  try {
    const table = parseJsonObject(bytes, "move table");
    return typeof table.base_commit === "string" ? table.base_commit : undefined;
  } catch {
    return undefined;
  }
}

export class HandEditsInvalid extends Error {
  readonly path?: string;

  constructor(message: string, path?: string) {
    super(message);
    this.path = path;
  }
}

export function parseHandEdits(bytes: Uint8Array, moveTableSha256: string): string[] {
  let table: Record<string, unknown>;
  try {
    table = parseJsonObject(bytes, "hand edits");
  } catch (error) {
    throw new HandEditsInvalid(errorMessage(error));
  }
  if (
    Object.keys(table).sort().join(",") !== "files,move_table_sha256,schema_version" ||
    table.schema_version !== 1 ||
    table.move_table_sha256 !== moveTableSha256 ||
    !Array.isArray(table.files)
  )
    throw new HandEditsInvalid("hand edits schema or move-table binding is invalid");
  const files: { path: string; reason: string }[] = [];
  for (const entry of table.files) {
    if (
      !entry ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      Object.keys(entry).sort().join(",") !== "path,reason" ||
      typeof entry.path !== "string" ||
      typeof entry.reason !== "string" ||
      !entry.reason.trim()
    )
      throw new HandEditsInvalid("hand edits file entry is invalid");
    try {
      requirePath(entry.path);
    } catch (error) {
      throw new HandEditsInvalid(errorMessage(error), entry.path);
    }
    files.push({ path: entry.path, reason: entry.reason });
  }
  for (let index = 1; index < files.length; index += 1) {
    const previous = files[index - 1];
    const current = files[index];
    if (
      previous &&
      current &&
      Buffer.compare(Buffer.from(previous.path), Buffer.from(current.path)) >= 0
    )
      throw new HandEditsInvalid(
        "hand edits paths must be strictly byte-sorted and unique",
        current.path,
      );
  }
  return files.map((entry) => entry.path);
}

export function parseJsonObject(bytes: Uint8Array, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeUtf8(bytes));
  } catch {
    throw new Error(`${label} must be UTF-8 JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error(`${label} must be a JSON object`);
  return parsed as Record<string, unknown>;
}

export function parseCodemodReport(value: unknown): {
  codemodCommit: string;
  baseCommit: string;
  moveTablePath: string;
  moveTableSha256: string;
  treeOid: string;
  effectiveTree: string;
  resolutionStatus: string;
  resolutionSha256: string | null;
} | null {
  if (!value || typeof value !== "object") return null;
  const report = value as Record<string, unknown>;
  const resolution = report.resolution_table;
  if (!resolution || typeof resolution !== "object") return null;
  const resolved = resolution as Record<string, unknown>;
  if (
    typeof report.codemod_commit !== "string" ||
    typeof report.base_commit !== "string" ||
    typeof report.move_table_path !== "string" ||
    typeof report.move_table_sha256 !== "string" ||
    typeof report.tree_oid !== "string" ||
    typeof report.effective_tree !== "string" ||
    typeof resolved.status !== "string"
  )
    return null;
  return {
    codemodCommit: report.codemod_commit,
    baseCommit: report.base_commit,
    moveTablePath: report.move_table_path,
    moveTableSha256: report.move_table_sha256,
    treeOid: report.tree_oid,
    effectiveTree: report.effective_tree,
    resolutionStatus: resolved.status,
    resolutionSha256: typeof resolved.sha256 === "string" ? resolved.sha256 : null,
  };
}

export function deriveGatePaths(
  entryPath: string,
  moves: readonly Move[],
  t0: TreeMap,
): Set<string> {
  const paths = new Set<string>([...GATE_MODULES, entryPath]);
  for (const move of moves) {
    for (const path of [...paths]) {
      if (move.kind === "file" && path === move.from) paths.add(move.to);
      else if (move.kind === "dir" && path.startsWith(`${move.from}/`))
        paths.add(`${move.to}${path.slice(move.from.length)}`);
    }
  }
  for (const path of t0.keys()) {
    if (
      /^docs\/governance\/candidates\/v4-roadmap\/migration\/issue[0-9]+-move-resolutions-[^/]+\.json$/.test(
        path,
      )
    )
      paths.add(path);
  }
  return paths;
}

export function changedPaths(left: TreeMap, right: TreeMap): string[] {
  return [...new Set([...left.keys(), ...right.keys()])].filter(
    (path) => !sameEntry(left.get(path), right.get(path)),
  );
}

export function sameEntry(left: TreeEntry | undefined, right: TreeEntry | undefined): boolean {
  return (
    left === right || (!!left && !!right && left.mode === right.mode && left.oid === right.oid)
  );
}

export function validPin(pin: RestructureMovePin): boolean {
  try {
    requirePath(pin.moveTablePath);
    requirePath(pin.handEditsPath);
    requirePath(pin.codemodEntryPath);
    return (
      /^[0-9a-f]{64}$/.test(pin.moveTableSha256) &&
      /^[0-9a-f]{64}$/.test(pin.handEditsSha256) &&
      (pin.resolutionsSha256 === null || /^[0-9a-f]{64}$/.test(pin.resolutionsSha256))
    );
  } catch {
    return false;
  }
}

export function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
export function reasonCompare(
  left: { code: string; path?: string },
  right: { code: string; path?: string },
): number {
  const order = REASON_ORDER.indexOf(left.code) - REASON_ORDER.indexOf(right.code);
  return order || Buffer.compare(Buffer.from(left.path ?? ""), Buffer.from(right.path ?? ""));
}
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
