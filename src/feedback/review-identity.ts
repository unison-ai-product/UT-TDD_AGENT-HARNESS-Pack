import { createHash } from "node:crypto";

export const REVIEW_REQUEST_SCHEMA_VERSION = "review-request/v1" as const;
/** authorModel を identity に含める版 (#2480)。authorModel の無い request は v1 のまま digest を変えない。 */
export const REVIEW_REQUEST_SCHEMA_VERSION_V2 = "review-request/v2" as const;

const REVISION_PATTERN = /^rv1-([a-f0-9]{64})$/;

export interface ReviewCustodyRequest {
  readonly memoryId: string;
  readonly pr: number;
  readonly exactHead: string;
  readonly reviewRevision: string;
  readonly authorFamily: "codex" | "claude";
  /** author の model (自己申告、#2480)。あれば identity (v2) に含め、requestDigest に束縛する。 */
  readonly authorModel?: string;
  readonly invocationNonce?: string;
}

function compareUtf16(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** RFC8785相当のキー順（locale依存を避けたUTF-16 code-unit順）でJSONを作る。 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => compareUtf16(left, right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function reviewIdentityObject(request: ReviewCustodyRequest): {
  schemaVersion: typeof REVIEW_REQUEST_SCHEMA_VERSION | typeof REVIEW_REQUEST_SCHEMA_VERSION_V2;
  memoryId: string;
  pr: number;
  exactHead: string;
  authorFamily: "codex" | "claude";
  authorModel?: string;
} {
  const base = {
    memoryId: request.memoryId,
    pr: request.pr,
    exactHead: request.exactHead,
    authorFamily: request.authorFamily,
  };
  if (request.authorModel === undefined) {
    return { schemaVersion: REVIEW_REQUEST_SCHEMA_VERSION, ...base };
  }
  return {
    schemaVersion: REVIEW_REQUEST_SCHEMA_VERSION_V2,
    ...base,
    authorModel: request.authorModel,
  };
}

export function reviewIdentityDigest(request: ReviewCustodyRequest): string {
  return createHash("sha256")
    .update(canonicalJson(reviewIdentityObject(request)), "utf8")
    .digest("hex");
}

export function canonicalReviewRevision(request: ReviewCustodyRequest): string {
  return `rv1-${reviewIdentityDigest(request)}`;
}

export function isStrictReviewRequest(request: ReviewCustodyRequest): boolean {
  const match = REVISION_PATTERN.exec(request.reviewRevision);
  return Boolean(match && match[1] === reviewIdentityDigest(request));
}
