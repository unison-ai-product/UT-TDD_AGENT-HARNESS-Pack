import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isReviewAuthorship, type ReviewAuthorship } from "../shared/review-family.ts";
import { reviewInputRoots } from "./review-input-roots.ts";
import { hasTerminalReviewReceipt, type ReviewCustodyRequest } from "./review-verdict-custody.ts";

export type ReviewRequestSplitVerdict = { ok: true } | { ok: false; reason: string };

/** 判定不能 (読めない・復元できない request) を示す内部の目印。 */
const UNREADABLE = Symbol("unreadable");

function unreadable(name: string): ReviewRequestSplitVerdict {
  return { ok: false, reason: `review_request_split_unreadable:${name}` };
}

function restoreCustodyRequest(value: Record<string, unknown>): ReviewCustodyRequest | undefined {
  const { memoryId, pr, exactHead, reviewRevision, authorModel, invocationNonce } = value;
  const { authorFamily, coAuthorFamilies } = value as Partial<ReviewAuthorship>;
  if (
    typeof memoryId !== "string" ||
    typeof pr !== "number" ||
    typeof exactHead !== "string" ||
    typeof reviewRevision !== "string" ||
    authorFamily === undefined ||
    !isReviewAuthorship(value) ||
    (authorModel !== undefined && typeof authorModel !== "string") ||
    (invocationNonce !== undefined && typeof invocationNonce !== "string")
  ) {
    return undefined;
  }
  return {
    memoryId,
    pr,
    exactHead,
    reviewRevision,
    authorFamily,
    ...(coAuthorFamilies === undefined ? {} : { coAuthorFamilies }),
    // authorModel は v2 identity (#2480) の digest 入力。落とすと終端 receipt を v1 digest で探して見失う。
    ...(authorModel === undefined ? {} : { authorModel }),
    ...(invocationNonce === undefined ? {} : { invocationNonce }),
  };
}

/** request ファイルを読む。JSON として読めない・オブジェクトでないなら UNREADABLE。 */
function readRequestFile(path: string): Record<string, unknown> | typeof UNREADABLE {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return UNREADABLE;
    return parsed as Record<string, unknown>;
  } catch {
    return UNREADABLE;
  }
}

/** custody (attempt 完了・receipt digest・supersede/conflict) が揃うときだけ終端とみなす。 */
function isTerminalInAnyRoot(roots: readonly string[], request: ReviewCustodyRequest): boolean {
  return roots.some((root) => {
    try {
      return hasTerminalReviewReceipt(root, request);
    } catch {
      return false;
    }
  });
}

function collectOtherMemoryRequests(
  roots: readonly string[],
  input: { memoryId: string; pr: number; exactHead: string },
): ReviewCustodyRequest[] | ReviewRequestSplitVerdict {
  const others: ReviewCustodyRequest[] = [];
  for (const root of roots) {
    const directory = join(root, ".ut-tdd", "review", "requests");
    if (!existsSync(directory)) continue;
    for (const name of readdirSync(directory)
      .filter((entry) => entry.endsWith(".json"))
      .sort()) {
      const value = readRequestFile(join(directory, name));
      if (value === UNREADABLE) return unreadable(name);
      if (value.pr !== input.pr || value.exactHead !== input.exactHead) continue;
      if (typeof value.memoryId !== "string") return unreadable(name);
      if (value.memoryId === input.memoryId) continue;
      const restored = restoreCustodyRequest(value);
      if (restored === undefined) return unreadable(name);
      others.push(restored);
    }
  }
  return others;
}

/**
 * UTV4-AC-010 (#421): 同じ PR / exactHead に、非終端の別 memoryId の
 * review request が既にあれば、新しい request の mint と provider 起動の前に拒否する。
 *
 * - request identity (`memoryId` を含む digest) は弱めない。別 memoryId は別 request のまま。
 * - 同じ memoryId の再入力は拒否しない (既存 request を再利用する経路)。
 * - 探索は同じ Git common dir の全 worktree (`reviewInputRoots`) を対象にする。
 * - 終端は receipt ファイルの存在ではなく custody (`hasTerminalReviewReceipt`) で判定する。
 * - 判定不能 (読めない request・worktree 列挙の失敗) は例外にせず fail-close する。
 */
export function findSplitReviewRequest(input: {
  repoRoot: string;
  request: { memoryId: string; pr: number; exactHead: string };
}): ReviewRequestSplitVerdict {
  let roots: string[];
  try {
    roots = reviewInputRoots(resolve(input.repoRoot));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `review_request_split_roots_failed:${message}` };
  }
  const others = collectOtherMemoryRequests(roots, input.request);
  if (!Array.isArray(others)) return others;
  const pending = others.find((request) => !isTerminalInAnyRoot(roots, request));
  if (!pending) return { ok: true };
  return {
    ok: false,
    reason:
      `review_request_split:non_terminal_other_memory_for_head:memoryId=${pending.memoryId}; ` +
      "同じ PR/HEAD に非終端の別 memoryId の request が有るため、実行前に拒否した。" +
      "既存 request の canonical memoryId を --review-memory-id で指定して再利用すること",
  };
}
