import type { GitTreeEntry } from "./reference-commit.ts";
import {
  mapMovedPath,
  type PlannedRewrite,
  type RewriteMove,
  rewriteBlob,
} from "./reference-rewrite.ts";

export interface TreePlanEntry extends GitTreeEntry {
  bytes?: Buffer;
}

export interface ReferenceTreePlanInput {
  entries: readonly GitTreeEntry[];
  blobs: ReadonlyMap<string, Buffer>;
  moves: readonly RewriteMove[];
  edits: readonly PlannedRewrite[];
  normalizePath: (path: string) => string;
}

export type ReferenceTreePlanResult =
  | {
      ok: true;
      entries: readonly TreePlanEntry[];
      movedFileCount: number;
      rewrittenFileCount: number;
    }
  | {
      ok: false;
      reason: "attribute_change" | "case_collision" | "rewrite_range_invalid" | "rewrite_overlap";
      paths?: readonly string[];
    };

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

/** Prepare target paths and rewritten bytes before any blob/tree/commit is written. */
export function planReferenceTree(input: ReferenceTreePlanInput): ReferenceTreePlanResult {
  const editsByFile = new Map<string, PlannedRewrite[]>();
  for (const edit of input.edits) {
    const sourceEntry = input.entries.find((entry) => entry.path === edit.file);
    if (!sourceEntry || sourceEntry.oid !== edit.blob) {
      return { ok: false, reason: "rewrite_range_invalid", paths: [edit.file] };
    }
    const edits = editsByFile.get(edit.file) ?? [];
    edits.push(edit);
    editsByFile.set(edit.file, edits);
  }

  const targetEntries: TreePlanEntry[] = [];
  let movedFileCount = 0;
  let rewrittenFileCount = 0;
  for (const entry of input.entries) {
    const path = mapMovedPath(entry.path, input.moves) ?? entry.path;
    if (path !== entry.path) movedFileCount += 1;
    if (entry.path.split("/").at(-1) === ".gitattributes" && path !== entry.path) {
      return { ok: false, reason: "attribute_change", paths: [entry.path, path] };
    }

    const fileEdits = editsByFile.get(entry.path);
    if (!fileEdits || fileEdits.length === 0) {
      targetEntries.push({ ...entry, path });
      continue;
    }
    if (entry.path.split("/").at(-1) === ".gitattributes") {
      return { ok: false, reason: "attribute_change", paths: [entry.path] };
    }
    const source = input.blobs.get(entry.oid);
    if (!source) return { ok: false, reason: "rewrite_range_invalid", paths: [entry.path] };
    const rewritten = rewriteBlob(source, fileEdits);
    if (!rewritten.ok) return { ok: false, reason: rewritten.reason, paths: [entry.path] };
    if (rewritten.bytes.equals(source)) {
      targetEntries.push({ ...entry, path });
    } else {
      rewrittenFileCount += 1;
      targetEntries.push({ ...entry, path, bytes: rewritten.bytes });
    }
  }

  const entriesByNormalizedPath = new Map<string, string>();
  for (const entry of targetEntries) {
    const parts = entry.path.split("/");
    for (let index = 1; index <= parts.length; index += 1) {
      const path = parts.slice(0, index).join("/");
      const normalized = input.normalizePath(path);
      const prior = entriesByNormalizedPath.get(normalized);
      if (prior !== undefined && prior !== path) {
        return {
          ok: false,
          reason: "case_collision",
          paths: [prior, path].sort(compareUtf8),
        };
      }
      entriesByNormalizedPath.set(normalized, path);
    }
  }
  targetEntries.sort((left, right) => compareUtf8(left.path, right.path));
  return { ok: true, entries: targetEntries, movedFileCount, rewrittenFileCount };
}
