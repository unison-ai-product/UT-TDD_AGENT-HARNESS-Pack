import { Buffer } from "node:buffer";
import { posix } from "node:path";
import type { MoveEntry, ReferenceKind } from "./reference-scan.ts";

export interface Candidate {
  start: number;
  end: number;
  move: MoveEntry;
  kind: ReferenceKind;
  text: string;
  resolvedText?: string;
  resolvedPath?: string;
  exclusion?: string;
}

const PATH_CHAR = /^[A-Za-z0-9_.-]$/;
const OUR_GITHUB_REPO = "unison-ai-product/ut-tdd_agent-harness";
export const RELATIVE_SUFFIXES = [
  "",
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".cjs",
  ".json",
  ".md",
  "/index.ts",
  "/index.tsx",
  "/index.js",
];

export function byteCompare(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function pathIsSameOrUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

export function mapMovedPath(path: string, moves: readonly MoveEntry[]): string | undefined {
  const move = moves.find((item) => pathIsSameOrUnder(path, item.from));
  if (!move) return undefined;
  return move.kind === "file" ? move.to : `${move.to}${path.slice(move.from.length)}`;
}

function bytePathChar(value: number | undefined): boolean {
  return value !== undefined && PATH_CHAR.test(String.fromCharCode(value));
}

function terminalPeriod(line: string, end: number): boolean {
  const after = line[end + 1];
  return (
    line[end] === "." && after !== "/" && after !== "\\" && !bytePathChar(after?.charCodeAt(0))
  );
}

function moveAt(line: string, start: number, move: MoveEntry): Candidate | undefined {
  const text = move.from;
  const end = start + text.length;
  if (line.slice(start, end) !== text) return undefined;
  const before = line[start - 1];
  const after = line[end];
  const sentencePeriod = terminalPeriod(line, end);
  if (
    bytePathChar(before?.charCodeAt(0)) ||
    (bytePathChar(after?.charCodeAt(0)) && !sentencePeriod)
  )
    return undefined;
  if (after === "/" && move.kind !== "dir") return undefined;
  if (before === "/" || before === "\\" || (!text.includes("/") && after !== "/")) {
    return { start, end, move, kind: "ambiguous", text };
  }
  return { start, end, move, kind: "path", text };
}

function findAll(line: string, needle: string): number[] {
  const offsets: number[] = [];
  for (let start = line.indexOf(needle); start >= 0; start = line.indexOf(needle, start + 1))
    offsets.push(start);
  return offsets;
}

function inSpan(index: number, span: { start: number; end: number }): boolean {
  return index >= span.start && index < span.end;
}

type UrlKind = "main_repo" | "excluded_pinned" | "excluded_foreign_repo";
function urlSpans(line: string): { start: number; end: number; kind: UrlKind }[] {
  const spans: { start: number; end: number; kind: UrlKind }[] = [];
  const url =
    /https?:\/\/(?:raw\.githubusercontent\.com\/[^/\s)]+\/[^/\s)]+\/[^/\s)]+\/[^\s)]+|github\.com\/[^/\s)]+\/[^/\s)]+\/(?:blob|tree|raw|blame|commits)\/[^/\s)]+\/[^\s)]+)/gi;
  for (const match of line.matchAll(url)) {
    const value = match[0];
    const start = match.index ?? 0;
    const end = start + value.length;
    const parts = value.match(
      /^https?:\/\/(?:raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)|github\.com\/([^/]+)\/([^/]+)\/(?:blob|tree|raw|blame|commits)\/([^/]+))/i,
    );
    if (!parts) continue;
    const owner = parts[1] ?? parts[4];
    const repo = parts[2] ?? parts[5];
    const ref = parts[3] ?? parts[6];
    if (`${owner}/${repo}`.toLocaleLowerCase("en-US") !== OUR_GITHUB_REPO) {
      spans.push({ start, end, kind: "excluded_foreign_repo" });
    } else if (/^[0-9A-Fa-f]{40}$/.test(ref)) {
      spans.push({ start, end, kind: "excluded_pinned" });
    } else {
      spans.push({ start, end, kind: "main_repo" });
    }
  }
  const historic = /\bgit\s+(?:show|cat-file\s+-p)\s+([^\s:]+):([^\s)]+)/g;
  for (const match of line.matchAll(historic)) {
    const index = match.index ?? 0;
    const refStart = index + match[0].indexOf(match[2]);
    spans.push({ start: refStart, end: refStart + match[2].length, kind: "excluded_pinned" });
  }
  return spans;
}

export interface CandidateIndex {
  moves: readonly MoveEntry[];
  files: ReadonlySet<string>;
  dirs: ReadonlySet<string>;
}

interface CandidateFileIndex {
  files: ReadonlySet<string>;
  dirs: ReadonlySet<string>;
}

interface PreparedSegmentCandidate {
  move: MoveEntry;
  quotedFirstSegment?: string;
  quotedPattern?: RegExp;
  escapedVariants: readonly string[];
}

const BASENAME_PATTERN_SOURCE_LIMIT = 4096;

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function prepareBasenameMatcher(moves: readonly MoveEntry[]): (line: string) => boolean {
  const names = [...new Set(moves.map((move) => posix.basename(move.from)))];
  if (names.length === 0) return () => false;

  const chunks: string[][] = [];
  let current: string[] = [];
  let currentLength = 0;
  for (const name of names) {
    const escaped = escapeRegexLiteral(name);
    const addedLength = escaped.length + (current.length > 0 ? 1 : 0);
    if (
      escaped.length + 4 > BASENAME_PATTERN_SOURCE_LIMIT ||
      (current.length > 0 && currentLength + addedLength + 4 > BASENAME_PATTERN_SOURCE_LIMIT)
    ) {
      if (escaped.length + 4 > BASENAME_PATTERN_SOURCE_LIMIT) return () => true;
      chunks.push(current);
      current = [];
      currentLength = 0;
    }
    current.push(escaped);
    currentLength += escaped.length + (current.length > 1 ? 1 : 0);
  }
  if (current.length > 0) chunks.push(current);

  const patterns = chunks.map((chunk) => new RegExp(`(?:${chunk.join("|")})`));
  return (line) => patterns.some((pattern) => pattern.test(line));
}

export type PreparedCandidateFinder = (
  line: string,
  file: string,
  index: CandidateFileIndex,
) => Candidate[];

function relativeCandidates(line: string, file: string, index: CandidateIndex): Candidate[] {
  const candidates: Candidate[] = [];
  const patterns: RegExp[] = [];
  if (file.endsWith(".md")) {
    patterns.push(/!?\[[^\]]*\]\(\s*(<[^>]+>|[^\s)]+)/dg);
    patterns.push(/^\s*\[[^\]]+\]:\s*(<[^>]+>|[^\s]+)/dg);
    patterns.push(/\b(?:href|src)\s*=\s*["']([^"']+)["']/dgi);
  }
  if (/\.(?:ts|tsx|js|mjs|cjs)$/.test(file)) {
    patterns.push(/\b(?:import|export)\b[^;\n]*?\bfrom\s*["']([^"']+)["']/dg);
    patterns.push(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/dg);
    patterns.push(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/dg);
    patterns.push(/\bimport\s*["']([^"']+)["']/dg);
  }
  const sourceMoved = mapMovedPath(file, index.moves) !== undefined;
  for (const pattern of patterns) {
    for (const match of line.matchAll(pattern)) {
      const captured = match[1] ?? "";
      const wrapper = captured.startsWith("<") && captured.endsWith(">") ? 1 : 0;
      const sourceIndex = (match.indices?.[1]?.[0] ?? 0) + wrapper;
      const raw = wrapper ? captured.slice(1, -1) : captured;
      const candidate = resolveRelativeCandidate({
        file,
        raw,
        start: sourceIndex,
        index,
        sourceMoved,
      });
      if (candidate) candidates.push(candidate);
    }
  }
  return candidates;
}

export function resolveRelativeCandidate(input: {
  file: string;
  raw: string;
  start: number;
  index: CandidateIndex;
  sourceMoved: boolean;
}): Candidate | undefined {
  const { file, raw, start, index, sourceMoved } = input;
  const { moves, files, dirs } = index;
  if (
    !raw ||
    raw.startsWith("/") ||
    raw.startsWith("#") ||
    raw.startsWith("//") ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)
  )
    return undefined;
  if (/\.(?:ts|tsx|js|mjs|cjs)$/.test(file) && !raw.startsWith("./") && !raw.startsWith("../"))
    return undefined;
  const pathPart = raw.split(/[?#]/, 1)[0] ?? "";
  const ending = raw.slice(pathPart.length);
  const resolved = posix.normalize(posix.join(posix.dirname(file), pathPart));
  const escapes = resolved === ".." || resolved.startsWith("../");
  let selected: string | undefined;
  if (!escapes) {
    selected = RELATIVE_SUFFIXES.map((suffix) => `${resolved}${suffix}`).find((candidate) =>
      files.has(candidate),
    );
    if (!selected && dirs.has(resolved)) selected = resolved;
  }
  const touchesMove = selected ? mapMovedPath(selected, moves) !== undefined : false;
  if (!sourceMoved && !touchesMove) return undefined;
  const owner = moves.find(
    (move) =>
      (selected && pathIsSameOrUnder(selected, move.from)) || pathIsSameOrUnder(file, move.from),
  );
  if (!owner) return undefined;
  const pathEnd = start + raw.length - ending.length;
  if (escapes || !selected)
    return {
      start,
      end: pathEnd,
      move: owner,
      kind: "ambiguous",
      text: raw.slice(0, raw.length - ending.length),
    };
  return {
    start,
    end: pathEnd,
    move: owner,
    kind: "relative",
    text: raw.slice(0, raw.length - ending.length),
    resolvedPath: selected,
  };
}

function segmentCandidates(line: string, moves: readonly MoveEntry[]): Candidate[] {
  return preparedSegmentCandidates(line, prepareSegmentCandidates(moves));
}
function prepareSegmentCandidates(moves: readonly MoveEntry[]): PreparedSegmentCandidate[] {
  return moves.map((move) => {
    const pieces = move.from.split("/");
    if (pieces.length < 2) return { move, escapedVariants: [] };
    const quoteClass = /["'`]/.source;
    const quoted = pieces
      .map((piece) =>
        [quoteClass, piece.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), quoteClass].join(""),
      )
      .join("\\s*,\\s*");
    const escapedSource = move.from.replaceAll("\\", "\\\\");
    return {
      move,
      quotedFirstSegment: pieces[0],
      quotedPattern: new RegExp(quoted, "g"),
      escapedVariants: [
        escapedSource.replaceAll("/", "\\/"),
        escapedSource.replaceAll("/", "\\\\"),
      ],
    };
  });
}
function preparedSegmentCandidates(
  line: string,
  prepared: readonly PreparedSegmentCandidate[],
  options: { quoted: boolean; escaped: boolean } = { quoted: true, escaped: true },
): Candidate[] {
  const candidates: Candidate[] = [];
  for (const { move, quotedFirstSegment, quotedPattern, escapedVariants } of prepared) {
    if (
      options.quoted &&
      quotedPattern &&
      quotedFirstSegment !== undefined &&
      line.includes(quotedFirstSegment)
    ) {
      for (const match of line.matchAll(quotedPattern)) {
        const start = match.index ?? 0;
        candidates.push({
          start,
          end: start + match[0].length,
          move,
          kind: "segment_split",
          text: match[0],
        });
      }
    }
    if (!options.escaped) continue;
    for (const text of escapedVariants) {
      for (const start of findAll(line, text)) {
        candidates.push({ start, end: start + text.length, move, kind: "segment_split", text });
      }
    }
  }
  return candidates;
}

function candidatesForLineWithSegments(
  line: string,
  file: string,
  context: { index: CandidateIndex; segments: Candidate[]; scanPathAndBasename: boolean },
): Candidate[] {
  const { index, segments } = context;
  const { scanPathAndBasename } = context;
  const { moves } = index;
  const spans = urlSpans(line);
  const candidates: Candidate[] = [];
  const relatives = relativeCandidates(line, file, index);
  candidates.push(...relatives);
  candidates.push(...segments);
  if (scanPathAndBasename) {
    for (const move of moves) {
      for (const start of findAll(line, move.from)) {
        const candidate = moveAt(line, start, move);
        if (!candidate) continue;
        const url = spans.find((span) => inSpan(start, span));
        if (url?.kind === "excluded_pinned" || url?.kind === "excluded_foreign_repo") {
          candidates.push({ ...candidate, kind: url.kind });
        } else if (url?.kind === "main_repo" && candidate.kind === "ambiguous") {
          candidates.push({ ...candidate, kind: "path" });
        } else {
          candidates.push(candidate);
        }
      }
    }
    for (const move of moves) {
      const name = posix.basename(move.from);
      for (const start of findAll(line, name)) {
        const end = start + name.length;
        if (candidates.some((item) => start < item.end && item.start < end)) continue;
        const sentencePeriod = terminalPeriod(line, end);
        if (
          bytePathChar(line[start - 1]?.charCodeAt(0)) ||
          (bytePathChar(line[end]?.charCodeAt(0)) && !sentencePeriod)
        )
          continue;
        candidates.push({
          start,
          end,
          move,
          kind: /^[A-Za-z]+$/.test(name) ? "tail_generic" : "tail_distinctive",
          text: name,
        });
      }
    }
  }
  const precedence: Record<ReferenceKind, number> = {
    excluded_pinned: 0,
    excluded_foreign_repo: 1,
    relative: 2,
    path: 3,
    segment_split: 4,
    ambiguous: 5,
    tail_distinctive: 6,
    tail_generic: 7,
    blocked_link: 8,
    blocked_binary: 9,
    excluded: 10,
  };
  candidates.sort(
    (left, right) =>
      left.start - right.start ||
      precedence[left.kind] - precedence[right.kind] ||
      right.end - right.start - (left.end - left.start) ||
      byteCompare(left.move.from, right.move.from),
  );
  const accepted: Candidate[] = [];
  for (const candidate of candidates) {
    if (accepted.some((item) => candidate.start < item.end && item.start < candidate.end)) continue;
    accepted.push(candidate);
  }
  return accepted;
}

/** Prepare move-table-only segment patterns once, then reuse them for each scanned line. */
export function prepareCandidateFinder(moves: readonly MoveEntry[]): PreparedCandidateFinder {
  const prepared = prepareSegmentCandidates(moves);
  const containsMoveBasename = prepareBasenameMatcher(moves);
  const segmentCache = new Map<string, Candidate[]>();
  const segmentCacheLimit = 4096;
  return (line, file, index) => {
    const scanPathAndBasename = containsMoveBasename(line);
    const hasQuote = line.includes('"') || line.includes("'") || line.includes("`");
    const hasQuotedSegment = hasQuote && line.includes(",");
    const hasEscapedSegment = line.includes("\\");
    const canContainSegment = hasQuotedSegment || hasEscapedSegment;
    if (!canContainSegment) {
      return candidatesForLineWithSegments(line, file, {
        index: { ...index, moves },
        segments: [],
        scanPathAndBasename,
      });
    }
    let segments = segmentCache.get(line);
    if (!segments) {
      segments = preparedSegmentCandidates(line, prepared, {
        quoted: hasQuotedSegment,
        escaped: hasEscapedSegment,
      }).map((candidate) => Object.freeze(candidate));
      if (segmentCache.size >= segmentCacheLimit) {
        const oldest = segmentCache.keys().next().value;
        if (oldest !== undefined) segmentCache.delete(oldest);
      }
      segmentCache.set(line, segments);
    }
    return candidatesForLineWithSegments(line, file, {
      index: { ...index, moves },
      segments: segments.map((candidate) => ({ ...candidate })),
      scanPathAndBasename,
    });
  };
}

/** Compatibility entry point; callers may continue supplying the original three-field index. */
export function candidatesForLine(line: string, file: string, index: CandidateIndex): Candidate[] {
  return candidatesForLineWithSegments(line, file, {
    index,
    segments: segmentCandidates(line, index.moves),
    scanPathAndBasename: true,
  });
}
