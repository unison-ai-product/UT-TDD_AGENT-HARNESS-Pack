import { Buffer } from "node:buffer";
import { posix } from "node:path";
import type { MoveEntry, ReferenceKind } from "./reference-scan.ts";

export interface Candidate {
  start: number;
  end: number;
  move: MoveEntry;
  kind: ReferenceKind;
  text: string;
  resolvedPath?: string;
  exclusion?: string;
}

const PATH_CHAR = /^[A-Za-z0-9_.-]$/;
const OUR_GITHUB_REPO = "unison-ai-product/ut-tdd_agent-harness";
const RELATIVE_SUFFIXES = [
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

function mapMovedPath(path: string, moves: readonly MoveEntry[]): string | undefined {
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
    } else if (ref.toLowerCase() !== "main") {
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

interface CandidateIndex {
  moves: readonly MoveEntry[];
  files: ReadonlySet<string>;
  dirs: ReadonlySet<string>;
}

function relativeCandidates(line: string, file: string, index: CandidateIndex): Candidate[] {
  const { moves, files, dirs } = index;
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
  const sourceMoved = mapMovedPath(file, moves) !== undefined;
  for (const pattern of patterns) {
    for (const match of line.matchAll(pattern)) {
      const captured = match[1] ?? "";
      const wrapper = captured.startsWith("<") && captured.endsWith(">") ? 1 : 0;
      const raw = wrapper ? captured.slice(1, -1) : captured;
      if (
        !raw ||
        raw.startsWith("/") ||
        raw.startsWith("#") ||
        raw.startsWith("//") ||
        /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)
      )
        continue;
      if (/\.(?:ts|tsx|js|mjs|cjs)$/.test(file) && !raw.startsWith("./") && !raw.startsWith("../"))
        continue;
      const pathPart = raw.split(/[?#]/, 1)[0] ?? "";
      const ending = raw.slice(pathPart.length);
      const sourceIndex = (match.indices?.[1]?.[0] ?? 0) + wrapper;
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
      if (!sourceMoved && !touchesMove) continue;
      const owner = moves.find(
        (move) =>
          (selected && pathIsSameOrUnder(selected, move.from)) ||
          pathIsSameOrUnder(file, move.from),
      );
      if (!owner) continue;
      const pathOffset = sourceIndex + (wrapper ? 0 : 0);
      const pathBytesEnd = pathOffset + raw.length - ending.length;
      if (escapes || !selected) {
        candidates.push({
          start: pathOffset,
          end: pathBytesEnd,
          move: owner,
          kind: "ambiguous",
          text: raw.slice(0, raw.length - ending.length),
        });
      } else {
        const move = owner;
        candidates.push({
          start: pathOffset,
          end: pathBytesEnd,
          move,
          kind: "relative",
          text: raw.slice(0, raw.length - ending.length),
          resolvedPath: selected,
        });
      }
    }
  }
  return candidates;
}

function segmentCandidates(line: string, moves: readonly MoveEntry[]): Candidate[] {
  const candidates: Candidate[] = [];
  for (const move of moves) {
    const pieces = move.from.split("/");
    // L6 §5: 区切りを持たない (1 要素の) 移動元には、分割も escape もする区切りが無い。
    if (pieces.length < 2) continue;
    const quoted = pieces
      .map((piece) => `[\\"'\\x60]${piece.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\"'\\x60]`)
      .join("\\s*,\\s*");
    const pattern = new RegExp(quoted, "g");
    for (const match of line.matchAll(pattern)) {
      const start = match.index ?? 0;
      candidates.push({
        start,
        end: start + match[0].length,
        move,
        kind: "segment_split",
        text: match[0],
      });
    }
    const escapedSource = move.from.replaceAll("\\", "\\\\");
    const escapedVariants = [
      escapedSource.replaceAll("/", "\\/"),
      escapedSource.replaceAll("/", "\\\\"),
    ];
    for (const text of escapedVariants) {
      for (const start of findAll(line, text)) {
        candidates.push({ start, end: start + text.length, move, kind: "segment_split", text });
      }
    }
  }
  return candidates;
}

export function candidatesForLine(line: string, file: string, index: CandidateIndex): Candidate[] {
  const { moves } = index;
  const spans = urlSpans(line);
  const candidates: Candidate[] = [];
  const relatives = relativeCandidates(line, file, index);
  candidates.push(...relatives);
  const segments = segmentCandidates(line, moves);
  candidates.push(...segments);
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
