import { posix } from "node:path";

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

export interface RewriteCandidate extends ByteRewrite {
  file: string;
  blob: string;
  kind: string;
  from: string;
  text: string;
  resolvedPath?: string;
}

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

export type ReferenceRewritePlan =
  | { ok: true; edits: readonly PlannedRewrite[] }
  | { ok: false; reason: "rewrite_unresolved"; unresolved: readonly RewriteCandidate[] };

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

export function planReferenceRewrites(
  hits: readonly RewriteCandidate[],
  moves: readonly RewriteMove[],
  resolutions: readonly RewriteResolution[],
): ReferenceRewritePlan {
  const resolutionByKey = new Map(
    resolutions.map(
      (resolution) =>
        [`${resolution.file}\0${resolution.blob}\0${resolution.offset}`, resolution] as const,
    ),
  );
  const edits: PlannedRewrite[] = [];
  const unresolved: RewriteCandidate[] = [];
  for (const hit of hits) {
    if (hit.kind === "blocked_link" || hit.kind === "blocked_binary") continue;
    const resolution = resolutionByKey.get(`${hit.file}\0${hit.blob}\0${hit.offset}`);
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
      if (replacement !== hit.text) {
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
