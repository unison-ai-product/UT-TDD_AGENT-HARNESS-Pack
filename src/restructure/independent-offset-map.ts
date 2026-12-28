import path from "node:path";
import { destinationOf } from "./independent-check-inputs.ts";
import type { MoveEntry, ReportOccurrence, ResolutionRow } from "./independent-check-types.ts";
import { scanOldPaths, type UrlPolicy } from "./independent-raw-scan.ts";

interface Edit {
  offset: number;
  length: number;
  /** HEAD に現れるべき bytes。null は「そのまま残す」(copy)。 */
  expect: Buffer | null;
  order: number;
  /** 移動の置換。HEAD が置換済みでなければ旧 path のまま残った出現として扱う (検査 6 が数える)。 */
  optional?: boolean;
}

const len = (text: string): number => Buffer.byteLength(text);

function collectEdits(input: {
  sourceFile?: string;
  sourcePaths?: ReadonlySet<string>;
  source: Buffer;
  moves: readonly MoveEntry[];
  rows: readonly ResolutionRow[];
  noOps: readonly ReportOccurrence[];
  urls: UrlPolicy;
}): Edit[] {
  const { source, moves, rows, noOps, urls, sourceFile, sourcePaths } = input;
  const edits: Edit[] = noOps.map((o) => ({
    offset: o.offset,
    length: len(o.text),
    expect: null,
    order: 0,
  }));
  for (const r of rows) {
    const expect = r.action === "replace" ? Buffer.from(r.replacement ?? "", "utf8") : null;
    edits.push({ offset: r.offset, length: len(r.text), expect, order: 0 });
  }
  const relativeEdits =
    sourceFile && sourcePaths
      ? relativeSpecifierEdits({ source, sourceFile, sourcePaths, moves })
      : [];
  for (const edit of relativeEdits) edits.push({ ...edit, order: 1 });
  for (const hit of scanOldPaths(source, moves, urls)) {
    const move = moves[hit.move];
    if (!move || hit.absolutePrefix !== undefined) continue;
    if (
      sourceFile &&
      sourcePaths &&
      !rawRelativeTargetExists({
        source,
        offset: hit.offset,
        end: hit.end,
        sourceFile,
        sourcePaths,
      })
    )
      continue;
    if (
      relativeEdits.some(
        (edit) => hit.offset >= edit.offset && hit.offset < edit.offset + edit.length,
      )
    )
      continue;
    edits.push({
      offset: hit.offset,
      length: len(move.from),
      expect: Buffer.from(move.to, "utf8"),
      order: 2,
      optional: true,
    });
  }
  return edits.sort((a, b) => a.offset - b.offset || a.order - b.order);
}

const PATH_BYTE = /^[A-Za-z0-9._/-]$/;

function rawRelativeTargetExists(input: {
  source: Buffer;
  offset: number;
  end: number;
  sourceFile: string;
  sourcePaths: ReadonlySet<string>;
}): boolean {
  const { source, offset, end, sourceFile, sourcePaths } = input;
  let start = offset;
  while (start > 0 && PATH_BYTE.test(String.fromCharCode(source[start - 1] ?? 0))) start -= 1;
  const raw = source.subarray(start, end).toString("utf8");
  return !raw.startsWith("./") && !raw.startsWith("../")
    ? true
    : relativeTarget(raw, sourceFile, sourcePaths) !== null;
}

function relativeTarget(
  relative: string,
  sourceFile: string,
  sourcePaths: ReadonlySet<string>,
): string | null {
  const target = path.posix.normalize(path.posix.join(path.posix.dirname(sourceFile), relative));
  const candidates = [
    target,
    ...[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"].map((suffix) => `${target}${suffix}`),
    ...["index.ts", "index.tsx", "index.js", "index.jsx"].map((name) => `${target}/${name}`),
  ];
  return candidates.find((candidate) => sourcePaths.has(candidate)) ?? null;
}

/** Resolve relative Markdown/import specifiers from source tree bytes, then map both endpoints. */
function relativeSpecifierEdits(input: {
  source: Buffer;
  sourceFile: string;
  sourcePaths: ReadonlySet<string>;
  moves: readonly MoveEntry[];
}): Array<{ offset: number; length: number; expect: Buffer }> {
  const { source, sourceFile, sourcePaths, moves } = input;
  const text = source.toString("utf8");
  const isMarkdown = /\.mdx?$/i.test(sourceFile);
  const isCode = /\.(?:[cm]?[jt]sx?)$/i.test(sourceFile);
  if (!isMarkdown && !isCode) return [];
  const expression = isMarkdown
    ? /\]\(\s*<?([^\s?#)>]+)(?:[?#][^\s)>]*)?>?\s*\)/g
    : /(?:\.\.\/|\.\/)(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+(?:\.[A-Za-z0-9._-]+)?/g;
  const edits: Array<{ offset: number; length: number; expect: Buffer }> = [];
  for (const match of text.matchAll(expression)) {
    const relative = isMarkdown ? match[1] : match[0];
    if (!relative || relative.startsWith("/") || relative.startsWith("#") || relative.includes(":"))
      continue;
    const matchIndex = match.index ?? 0;
    const index = isMarkdown ? matchIndex + match[0].indexOf(relative) : matchIndex;
    const isModuleSpecifier =
      isCode &&
      /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\b(?:vi|jest)\.mock\s*\(\s*|\bimport\s*)["']?$/.test(
        text.slice(Math.max(0, index - 120), index),
      );
    if (!isMarkdown && !isModuleSpecifier) continue;
    const target = relativeTarget(relative, sourceFile, sourcePaths);
    if (!target) continue;
    const newFile = destinationOf(sourceFile, moves);
    const newTarget = destinationOf(target, moves);
    if (newFile === sourceFile && newTarget === target) continue;
    let rewritten = path.posix.relative(path.posix.dirname(newFile), newTarget);
    if (isCode && !rewritten.startsWith(".")) rewritten = `./${rewritten}`;
    if (
      isCode &&
      relative.startsWith("./") &&
      !rewritten.startsWith("./") &&
      !rewritten.startsWith("../")
    ) {
      rewritten = `./${rewritten}`;
    }
    if (rewritten === relative) continue;
    const offset = Buffer.byteLength(text.slice(0, index));
    edits.push({
      offset,
      length: Buffer.byteLength(relative),
      expect: Buffer.from(rewritten, "utf8"),
    });
  }
  return edits;
}

/**
 * source と HEAD の同じ file を並行に歩き、移動表と解決表が許す置換だけを適用して
 * no-op の source offset ごとの期待 HEAD offset を導く。証明できなければ null (fail-close)。
 */
export function expectedHeadOffsets(input: {
  sourceFile?: string;
  sourcePaths?: ReadonlySet<string>;
  source: Buffer;
  head: Buffer;
  moves: readonly MoveEntry[];
  rows: readonly ResolutionRow[];
  noOps: readonly ReportOccurrence[];
  /** no-op report offsets plus any independently verified keep anchors to map through the same edits. */
  anchors?: readonly number[];
  urls: UrlPolicy;
}): Map<number, number> | null {
  const { source, head } = input;
  const found = new Map<number, number>();
  const anchorOffsets = new Set([...input.noOps.map((o) => o.offset), ...(input.anchors ?? [])]);
  let i = 0;
  let j = 0;
  for (const edit of collectEdits(input)) {
    if (edit.offset < i) continue;
    const gap = edit.offset - i;
    if (!source.subarray(i, i + gap).equals(head.subarray(j, j + gap))) return null;
    i += gap;
    j += gap;
    if (edit.expect === null) {
      if (!source.subarray(i, i + edit.length).equals(head.subarray(j, j + edit.length)))
        return null;
      if (anchorOffsets.has(i)) found.set(i, j);
      j += edit.length;
    } else if (head.subarray(j, j + edit.expect.length).equals(edit.expect)) {
      j += edit.expect.length;
    } else if (
      edit.optional &&
      source.subarray(i, i + edit.length).equals(head.subarray(j, j + edit.length))
    ) {
      j += edit.length;
    } else {
      return null;
    }
    i += edit.length;
  }
  const tail = source.subarray(i);
  return tail.equals(head.subarray(j)) ? found : null;
}
