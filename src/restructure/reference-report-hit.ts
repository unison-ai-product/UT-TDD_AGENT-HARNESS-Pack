import type { PlannedRewrite, RewriteInputHit } from "./reference-rewrite.ts";

/** The strict occurrence shape admitted by the independent report decoder. */
export interface ReferenceReportHit extends RewriteInputHit {
  replacement: string;
}

/** Project scanner metadata away while binding the report replacement to its actual edit. */
export function projectReferenceHit(
  hit: RewriteInputHit,
  edit: PlannedRewrite,
): ReferenceReportHit {
  if (
    hit.file !== edit.file ||
    hit.blob !== edit.blob ||
    hit.offset !== edit.offset ||
    hit.end !== edit.end
  ) {
    throw new Error("rewrite does not identify the scanned occurrence");
  }
  return {
    file: hit.file,
    blob: hit.blob,
    offset: hit.offset,
    end: hit.end,
    text: hit.text,
    replacement: edit.replacement,
    kind: hit.kind,
    from: hit.from,
    ...(hit.resolvedPath !== undefined ? { resolvedPath: hit.resolvedPath } : {}),
  };
}

/** Report an occurrence that was not edited as its unchanged source text. */
export function projectUnchangedReferenceHit(hit: RewriteInputHit): ReferenceReportHit {
  return {
    file: hit.file,
    blob: hit.blob,
    offset: hit.offset,
    end: hit.end,
    text: hit.text,
    replacement: hit.text,
    kind: hit.kind,
    from: hit.from,
    ...(hit.resolvedPath !== undefined ? { resolvedPath: hit.resolvedPath } : {}),
  };
}
