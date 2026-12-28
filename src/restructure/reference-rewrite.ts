import { posix } from "node:path";
import { occurrenceKey } from "./occurrence-key.ts";

export interface ByteRewrite {
  offset: number;
  end: number;
  replacement: string | Buffer;
}

export interface RewriteMove {
  from: string;
  to: string;
  kind: "file" | "dir";
}

export interface RewriteInputHit {
  file: string;
  blob: string;
  offset: number;
  end: number;
  kind: string;
  from: string;
  text: string;
  resolvedPath?: string;
  resolvedText?: string;
  replacement?: string | Buffer;
}

export type RewriteCandidate = RewriteInputHit & ByteRewrite;

export interface RewriteResolution {
  file: string;
  blob: string;
  offset: number;
  action: "keep" | "replace";
  replacement?: string;
}

export interface PlannedRewrite {
  file: string;
  blob: string;
  offset: number;
  end: number;
  replacement: string;
}

export type ReferenceRewritePlan<Hit extends RewriteInputHit = RewriteCandidate> =
  | { ok: true; edits: readonly PlannedRewrite[] }
  | { ok: false; reason: "rewrite_unresolved"; unresolved: readonly Hit[] };

export type RewriteBlobResult =
  | { ok: true; bytes: Buffer; applied: number }
  | { ok: false; reason: "rewrite_range_invalid" | "rewrite_overlap" };

/** Apply sorted, non-overlapping edits against the original blob bytes exactly once. */
export function rewriteBlob(source: Buffer, rewrites: readonly ByteRewrite[]): RewriteBlobResult {
  const edits = [...rewrites].sort(
    (left, right) => left.offset - right.offset || left.end - right.end,
  );
  let cursor = 0;
  let priorOffset = -1;
  for (const edit of edits) {
    if (
      !Number.isSafeInteger(edit.offset) ||
      !Number.isSafeInteger(edit.end) ||
      edit.offset < 0 ||
      edit.end < edit.offset ||
      edit.end > source.length
    ) {
      return { ok: false, reason: "rewrite_range_invalid" };
    }
    if (edit.offset < cursor || edit.offset === priorOffset) {
      return { ok: false, reason: "rewrite_overlap" };
    }
    cursor = edit.end;
    priorOffset = edit.offset;
  }
  if (edits.length === 0) return { ok: true, bytes: Buffer.from(source), applied: 0 };

  const chunks: Buffer[] = [];
  cursor = 0;
  for (const edit of edits) {
    chunks.push(source.subarray(cursor, edit.offset));
    chunks.push(
      typeof edit.replacement === "string"
        ? Buffer.from(edit.replacement, "utf8")
        : edit.replacement,
    );
    cursor = edit.end;
  }
  chunks.push(source.subarray(cursor));
  return { ok: true, bytes: Buffer.concat(chunks), applied: edits.length };
}

export interface PlanReferenceRewritesInput<Hit extends RewriteInputHit> {
  readonly hits: readonly Hit[];
  readonly moves: readonly RewriteMove[];
  readonly resolutions: readonly RewriteResolution[];
}

export function planReferenceRewrites<Hit extends RewriteInputHit>(
  input: PlanReferenceRewritesInput<Hit>,
): ReferenceRewritePlan<Hit> {
  const { hits, moves, resolutions } = input;
  const resolutionByKey = new Map<string, RewriteResolution>(
    resolutions.map((resolution) => [occurrenceKey(resolution), resolution] as const),
  );
  const edits: PlannedRewrite[] = [];
  const unresolved: Hit[] = [];
  for (const hit of hits) {
    const key = occurrenceKey(hit);
    if (hit.kind === "blocked_link" || hit.kind === "blocked_binary") continue;
    const resolution = resolutionByKey.get(key);
    if (resolution) {
      if (resolution.action === "keep") continue;
      if (resolution.replacement === undefined || hit.kind === "path" || hit.kind === "relative") {
        unresolved.push(hit);
        continue;
      }
      edits.push({
        file: hit.file,
        blob: hit.blob,
        offset: hit.offset,
        end: hit.end,
        replacement: resolution.replacement,
      });
      continue;
    }
    if (
      ["excluded", "excluded_pinned", "excluded_foreign_repo", "tail_generic"].includes(hit.kind)
    ) {
      continue;
    }
    if (hit.kind === "path") {
      const replacement = mapMovedPath(hit.text, moves) ?? mapMovedPath(hit.from, moves);
      if (!replacement) {
        unresolved.push(hit);
      } else if (replacement !== hit.text) {
        edits.push({
          file: hit.file,
          blob: hit.blob,
          offset: hit.offset,
          end: hit.end,
          replacement,
        });
      }
      continue;
    }
    if (hit.kind === "relative") {
      if (!hit.resolvedPath) {
        unresolved.push(hit);
        continue;
      }
      const movedSource = mapMovedPath(hit.file, moves) ?? hit.file;
      const movedTarget = mapMovedPath(hit.resolvedPath, moves) ?? hit.resolvedPath;
      const relative = posix.relative(posix.dirname(movedSource), movedTarget);
      const isModuleSpecifier = /\.(?:ts|tsx|js|mjs|cjs)$/.test(hit.file);
      const isRelativeSpecifier = relative.startsWith("./") || relative.startsWith("../");
      const replacement = isModuleSpecifier && !isRelativeSpecifier ? `./${relative}` : relative;
      if (replacement !== (hit.resolvedText ?? hit.text)) {
        edits.push({
          file: hit.file,
          blob: hit.blob,
          offset: hit.offset,
          end: hit.end,
          replacement,
        });
      }
      continue;
    }
    if (
      ["ambiguous", "segment_split", "tail_distinctive", "blocked_link", "blocked_binary"].includes(
        hit.kind,
      )
    ) {
      unresolved.push(hit);
      continue;
    }
    unresolved.push(hit);
  }
  if (unresolved.length > 0) {
    return { ok: false, reason: "rewrite_unresolved", unresolved };
  }
  edits.sort(
    (left, right) =>
      Buffer.compare(Buffer.from(left.file, "utf8"), Buffer.from(right.file, "utf8")) ||
      left.offset - right.offset ||
      left.end - right.end,
  );
  return { ok: true, edits };
}

export function mapMovedPath(path: string, moves: readonly RewriteMove[]): string | undefined {
  const move = moves
    .filter(
      (candidate) =>
        path === candidate.from ||
        (candidate.kind === "dir" && path.startsWith(`${candidate.from}/`)),
    )
    .sort(
      (left, right) =>
        Buffer.byteLength(right.from, "utf8") - Buffer.byteLength(left.from, "utf8") ||
        Buffer.compare(Buffer.from(left.from, "utf8"), Buffer.from(right.from, "utf8")),
    )[0];
  if (!move) return undefined;
  return move.kind === "file" ? move.to : `${move.to}${path.slice(move.from.length)}`;
}
