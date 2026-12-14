/*
 * (d) 旧 path の不在と非参照の検査 (Issue #2339、L6 placement-guard §4)。
 * 入力は移動表と tree を読む口だけで、working tree・git・codemod の module を読まない。
 */

export interface OldPathMove {
  from: string;
  to: string;
  kind: "file" | "dir";
}

export interface OldPathMoveTable {
  moves: readonly OldPathMove[];
}

export interface TreeReaderPort {
  listFiles(): readonly string[];
  readText(path: string): string | null;
}

export interface AbsentFailure {
  from: string;
  kind: "file" | "dir";
}

export interface ReferenceFailure {
  from: string;
  path: string;
  offset: number;
  /** 出現を含む path 状の token (path の文字の連続) 全体。keepOccurrences の text と照合する。 */
  text: string;
}

export interface OldPathAbsenceResult {
  ok: boolean;
  absentFailures: AbsentFailure[];
  referenceFailures: ReferenceFailure[];
}

const PATH_CHAR = /[A-Za-z0-9_\-./\\]/;
const NAME_CHAR = /[A-Za-z0-9_\-.]/;

function occurrences(content: string, needle: string): number[] {
  const found: number[] = [];
  if (needle === "") return found;
  for (let at = content.indexOf(needle); at >= 0; at = content.indexOf(needle, at + 1)) {
    found.push(at);
  }
  return found;
}

function variants(path: string): string[] {
  const back = path.replaceAll("/", "\\");
  return back === path ? [path] : [path, back];
}

function tokenAround(content: string, start: number, end: number): string {
  let from = start;
  let to = end;
  while (from > 0 && PATH_CHAR.test(content[from - 1] ?? "")) from -= 1;
  while (to < content.length && PATH_CHAR.test(content[to] ?? "")) to += 1;
  return content.slice(from, to);
}

function findReferences(content: string, move: OldPathMove): { offset: number; text: string }[] {
  const targetRanges = variants(move.to).flatMap((target) =>
    occurrences(content, target).map((at) => [at, at + target.length] as const),
  );
  const seen = new Set<number>();
  const hits: { offset: number; text: string }[] = [];
  for (const needle of variants(move.from)) {
    for (const at of occurrences(content, needle)) {
      const end = at + needle.length;
      if (at > 0 && PATH_CHAR.test(content[at - 1] ?? "")) continue;
      if (end < content.length && NAME_CHAR.test(content[end] ?? "")) continue;
      if (targetRanges.some(([s, e]) => at < e && s < end)) continue;
      if (seen.has(at)) continue;
      seen.add(at);
      hits.push({ offset: at, text: tokenAround(content, at, end) });
    }
  }
  return hits.sort((a, b) => a.offset - b.offset);
}

export function checkOldPathsAbsent(input: {
  moveTable: OldPathMoveTable;
  tree: TreeReaderPort;
  excludedPrefixes: readonly string[];
  keepOccurrences: readonly { path: string; text: string }[];
}): OldPathAbsenceResult {
  if (!Array.isArray(input.excludedPrefixes)) {
    throw new TypeError("excludedPrefixes is required (no default exclusion list)");
  }
  const files = [...input.tree.listFiles()].sort();
  const absentFailures: AbsentFailure[] = [];
  const referenceFailures: ReferenceFailure[] = [];
  const keep = new Set(input.keepOccurrences.map((k) => JSON.stringify([k.path, k.text])));
  const scanned = files.filter(
    (f) => !input.excludedPrefixes.some((prefix) => f.startsWith(prefix)),
  );

  for (const move of input.moveTable.moves) {
    const present =
      move.kind === "file"
        ? files.includes(move.from)
        : files.some((f) => f.startsWith(`${move.from}/`));
    if (present) absentFailures.push({ from: move.from, kind: move.kind });

    for (const path of scanned) {
      const content = input.tree.readText(path);
      if (content === null) continue;
      for (const hit of findReferences(content, move)) {
        if (keep.has(JSON.stringify([path, hit.text]))) continue;
        referenceFailures.push({ from: move.from, path, offset: hit.offset, text: hit.text });
      }
    }
  }
  return {
    ok: absentFailures.length === 0 && referenceFailures.length === 0,
    absentFailures,
    referenceFailures,
  };
}
