import { TextDecoder } from "node:util";
import { astSpecifierCandidates } from "./ast-specifier-candidates.ts";
import { listTreeFiles, readBlobs, type TreeEntry } from "./git-tree.ts";
import { byteCompare, type Candidate, prepareCandidateFinder } from "./reference-candidates.ts";

export interface MoveEntry {
  from: string;
  to: string;
  kind: "file" | "dir";
}

export type ReferenceKind =
  | "excluded_pinned"
  | "excluded_foreign_repo"
  | "relative"
  | "path"
  | "segment_split"
  | "ambiguous"
  | "tail_distinctive"
  | "tail_generic"
  | "blocked_link"
  | "blocked_binary"
  | "excluded";
const REFERENCE_KINDS: readonly ReferenceKind[] = [
  "excluded_pinned",
  "excluded_foreign_repo",
  "relative",
  "path",
  "segment_split",
  "ambiguous",
  "tail_distinctive",
  "tail_generic",
  "blocked_link",
  "blocked_binary",
  "excluded",
];

export type ReferenceContext = "runtime" | "mention" | "other";

export interface ReferenceHit {
  file: string;
  blob: string;
  offset: number;
  /** Exclusive UTF-8 byte offset. */
  end: number;
  line: number;
  column: number;
  kind: ReferenceKind;
  from: string;
  text: string;
  context: ReferenceContext;
  resolvedPath?: string;
  resolvedText?: string;
  exclusion?: string;
}

export type FileDisposition =
  | "rewrite"
  | "excluded"
  | "blocked_link"
  | "blocked_binary"
  | "non_text"
  | "gitlink";

export interface FileSummary {
  file: string;
  blob: string;
  mode: string;
  disposition: FileDisposition;
  exclusion?: string;
  candidates: number;
  hits: number;
}

export interface ReferenceScan {
  base_commit: string;
  hits: ReferenceHit[];
  fileSummaries: FileSummary[];
  summary: Record<string, number>;
}

interface LineData {
  text: string;
  bytes: Buffer;
  offset: number;
  number: number;
}

const EXCLUSIONS = [
  ["docs/archive/", "archive"],
  ["docs/governance/candidates/v4-roadmap/migration/", "migration_evidence"],
  [".ut-tdd/", "runtime_state"],
  ["docs/handover/", "handover"],
  ["docs/migration/", "migration"],
] as const;
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function exclusionFor(path: string): string | undefined {
  return EXCLUSIONS.find(([root]) => path.startsWith(root))?.[1];
}

function lineEntries(bytes: Buffer): LineData[] {
  const lines: LineData[] = [];
  let start = 0;
  let number = 1;
  for (let cursor = 0; cursor <= bytes.length; cursor += 1) {
    if (cursor !== bytes.length && bytes[cursor] !== 10) continue;
    const lineBytes = bytes.subarray(start, cursor);
    lines.push({ text: TEXT_DECODER.decode(lineBytes), bytes: lineBytes, offset: start, number });
    start = cursor + 1;
    number += 1;
  }
  return lines;
}

export function classifyReferenceContext(file: string, line: string): ReferenceContext {
  if (
    file.startsWith("docs/") ||
    file.endsWith(".md") ||
    /^\s*(?:\/\/|\/\*|\*|<!--|#)/.test(line) ||
    /(?:^|\s)\/\//.test(line) ||
    /<!--/.test(line)
  )
    return "mention";
  if (
    file.startsWith(".github/") ||
    file.startsWith(".claude/") ||
    (/\b(?:join|resolve|normalize|readFile|stat|exists|import|require|glob)\b/.test(line) &&
      /\.(?:[cm]?tsx?)$/.test(file))
  )
    return "runtime";
  return "other";
}

function toByteIndex(line: string, characterIndex: number): number {
  return Buffer.byteLength(line.slice(0, characterIndex), "utf8");
}

function makeHit(entry: TreeEntry, line: LineData, candidate: Candidate): ReferenceHit {
  const context = classifyReferenceContext(entry.path, line.text);
  const startByte = toByteIndex(line.text, candidate.start);
  const endByte = toByteIndex(line.text, candidate.end);
  return {
    file: entry.path,
    blob: entry.oid,
    offset: line.offset + startByte,
    end: line.offset + endByte,
    line: line.number,
    column: startByte + 1,
    kind: candidate.kind,
    from: candidate.move.from,
    text: candidate.text,
    context,
    ...(candidate.resolvedPath ? { resolvedPath: candidate.resolvedPath } : {}),
    ...(candidate.resolvedText ? { resolvedText: candidate.resolvedText } : {}),
    ...(candidate.exclusion ? { exclusion: candidate.exclusion } : {}),
  };
}

function compareHits(left: ReferenceHit, right: ReferenceHit): number {
  return (
    byteCompare(left.file, right.file) ||
    left.offset - right.offset ||
    byteCompare(left.from, right.from) ||
    byteCompare(left.kind, right.kind)
  );
}

function matchingOpaqueBytes(
  entry: TreeEntry,
  blob: Buffer,
  { moves, kind }: { moves: readonly MoveEntry[]; kind: "blocked_link" | "blocked_binary" },
): ReferenceHit[] {
  const hits: ReferenceHit[] = [];
  for (const move of moves) {
    const needle = Buffer.from(move.from, "utf8");
    for (
      let offset = blob.indexOf(needle);
      offset >= 0;
      offset = blob.indexOf(needle, offset + 1)
    ) {
      hits.push({
        file: entry.path,
        blob: entry.oid,
        offset,
        end: offset + needle.length,
        line: 0,
        column: 0,
        kind,
        from: move.from,
        text: move.from,
        context: "other",
      });
    }
  }
  return hits;
}

function mergeLineMocks(
  candidates: Candidate[],
  mockCandidates: readonly Candidate[],
  { charOffset, line }: { charOffset: number; line: LineData },
): void {
  for (const candidate of mockCandidates) {
    if (candidate.start >= charOffset && candidate.end <= charOffset + line.text.length) {
      const local = {
        ...candidate,
        start: candidate.start - charOffset,
        end: candidate.end - charOffset,
      };
      for (let index = candidates.length - 1; index >= 0; index -= 1) {
        const existing = candidates[index];
        if (existing && local.start < existing.end && existing.start < local.end) {
          candidates.splice(index, 1);
        }
      }
      candidates.push(local);
    }
  }
}

/** Scan frozen Git objects for move-related references. The worktree and Git filters are never read. */
export function scanReferences({
  repo,
  baseCommit,
  moves,
  effectiveTree,
}: {
  repo: string;
  baseCommit: string;
  moves: readonly MoveEntry[];
  effectiveTree?: string;
}): ReferenceScan {
  const entries = listTreeFiles(repo, effectiveTree ?? baseCommit);
  const blobs = readBlobs(repo, entries);
  const paths = new Set(
    entries
      .filter((entry) => entry.type === "blob" && entry.mode !== "120000")
      .map((entry) => entry.path),
  );
  const dirs = new Set<string>(["."]);
  for (const path of paths) {
    const pieces = path.split("/");
    for (let index = 1; index < pieces.length; index += 1)
      dirs.add(pieces.slice(0, index).join("/"));
  }
  const findCandidatesForLine = prepareCandidateFinder(moves);
  const hits: ReferenceHit[] = [];
  const fileSummaries: FileSummary[] = [];
  for (const entry of entries) {
    const exclusion = exclusionFor(entry.path);
    if (entry.type === "commit") {
      fileSummaries.push({
        file: entry.path,
        blob: entry.oid,
        mode: entry.mode,
        disposition: "gitlink",
        candidates: 0,
        hits: 0,
      });
      continue;
    }
    const blob = blobs.get(entry.oid);
    if (!blob) throw new Error(`Git tree blob ${entry.oid} is unavailable`);
    if (exclusion) {
      const before = hits.length;
      for (const candidate of matchingOpaqueBytes(entry, blob, { moves, kind: "blocked_binary" })) {
        hits.push({ ...candidate, kind: "excluded", exclusion });
      }
      fileSummaries.push({
        file: entry.path,
        blob: entry.oid,
        mode: entry.mode,
        disposition: "excluded",
        exclusion,
        candidates: hits.length - before,
        hits: hits.length - before,
      });
      continue;
    }
    if (entry.mode === "120000") {
      const linkHits = matchingOpaqueBytes(entry, blob, { moves, kind: "blocked_link" });
      hits.push(...linkHits);
      fileSummaries.push({
        file: entry.path,
        blob: entry.oid,
        mode: entry.mode,
        disposition: "blocked_link",
        candidates: linkHits.length,
        hits: linkHits.length,
      });
      continue;
    }
    if (entry.type !== "blob") continue;
    const isBinary = blob.includes(0);
    let text: string | undefined;
    if (!isBinary) {
      try {
        text = TEXT_DECODER.decode(blob);
      } catch {
        text = undefined;
      }
    }
    if (text === undefined) {
      const binaryHits = matchingOpaqueBytes(entry, blob, { moves, kind: "blocked_binary" });
      hits.push(...binaryHits);
      fileSummaries.push({
        file: entry.path,
        blob: entry.oid,
        mode: entry.mode,
        disposition: binaryHits.length ? "blocked_binary" : "non_text",
        candidates: binaryHits.length,
        hits: binaryHits.length,
      });
      continue;
    }
    const before = hits.length;
    const lines = lineEntries(blob);
    const astCandidates = astSpecifierCandidates({
      text,
      file: entry.path,
      moves,
      files: paths,
      dirs,
    });
    let charOffset = 0;
    for (const line of lines) {
      const candidates = findCandidatesForLine(line.text, entry.path, { files: paths, dirs });
      mergeLineMocks(candidates, astCandidates, { charOffset, line });
      for (const candidate of candidates) hits.push(makeHit(entry, line, candidate));
      charOffset += line.text.length + 1;
    }
    fileSummaries.push({
      file: entry.path,
      blob: entry.oid,
      mode: entry.mode,
      disposition: "rewrite",
      candidates: hits.length - before,
      hits: hits.length - before,
    });
  }
  hits.sort(compareHits);
  const summary: Record<string, number> = Object.fromEntries(
    REFERENCE_KINDS.map((kind) => [kind, 0]),
  );
  for (const hit of hits) summary[hit.kind] = (summary[hit.kind] ?? 0) + 1;
  return { base_commit: baseCommit, hits, fileSummaries, summary };
}
