/**
 * AC-046 の起草元 evidence の取得 (L6 `draft-issue-readiness.md` §3)。
 * source は Git の `origin/main`、review は既存の review custody (request / receipt / audit) を読む。
 * 読み取りに失敗したものは unknown (開始不可) とし、新しい ledger や write 経路は作らない。
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReviewReceipt, ReviewRequest } from "../feedback/review-dispatch.ts";
import { loadReviewInputs } from "../feedback/review-merge-gate.ts";
import {
  hasTerminalReviewReceipt,
  isStrictReviewRequest,
  type ReviewCustodyRequest,
  reviewIdentityDigest,
} from "../feedback/review-verdict-custody.ts";
import type { DraftEvidencePorts, DraftReadiness, UpstreamRef } from "./draft-readiness.ts";

export const DRAFT_MAIN_REF = "origin/main";

/** git の実行結果。exit 0 以外・起動失敗は status に載せる (throw しない)。 */
export type GitRunner = (args: string[]) => { status: number; stdout: string };

export function createGitRunner(repoRoot: string): GitRunner {
  return (args) => {
    try {
      const stdout = execFileSync("git", ["-C", repoRoot, ...args], {
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 8 * 1024 * 1024,
      });
      return { status: 0, stdout };
    } catch (error) {
      const status = (error as { status?: unknown }).status;
      return { status: typeof status === "number" ? status : -1, stdout: "" };
    }
  };
}

const unknown = (reason: string): DraftReadiness => ({ state: "unknown", reason });
const blocked = (reason: string): DraftReadiness => ({ state: "blocked", reason });
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---/;

function frontmatterValue(text: string, key: string): string | undefined {
  const block = FRONTMATTER.exec(text)?.[1];
  if (block === undefined) return undefined;
  const m = new RegExp(`^${key}:\\s*(.+?)\\s*$`, "m").exec(block);
  return m?.[1]?.replace(/^["']|["']$/g, "");
}

/** revision 上の文書が confirmed か。取得失敗は unknown、欠落・未確定は blocked。 */
function confirmedAt(
  git: GitRunner,
  revision: string,
  path: string,
): DraftReadiness & { text?: string } {
  const exists = git(["cat-file", "-e", `${revision}:${path}`]);
  if (exists.status === 128 || exists.status === 1) return blocked("source-missing");
  if (exists.status !== 0) return unknown("git-unavailable");
  const shown = git(["show", `${revision}:${path}`]);
  if (shown.status !== 0) return unknown("git-unavailable");
  if (frontmatterValue(shown.stdout, "status") !== "confirmed")
    return blocked("source-unconfirmed");
  return { state: "ready", text: shown.stdout };
}

/** L6 §2 の 2: revision が main に含まれ、path と pair が confirmed で、main の blob と一致する。 */
export function checkSource(git: GitRunner, ref: UpstreamRef): DraftReadiness {
  const { revision, path } = ref;
  const type = git(["cat-file", "-t", revision]);
  if (type.status !== 0)
    return type.status === 128 ? blocked("revision-missing") : unknown("git-unavailable");
  const ancestor = git(["merge-base", "--is-ancestor", revision, DRAFT_MAIN_REF]);
  if (ancestor.status === 1) return blocked("revision-not-on-main");
  if (ancestor.status !== 0) return unknown("git-unavailable");
  const doc = confirmedAt(git, revision, path);
  if (doc.state !== "ready") return doc;
  const pair = frontmatterValue(doc.text ?? "", "pair_artifact");
  if (pair !== undefined) {
    const paired = confirmedAt(git, revision, pair);
    if (paired.state !== "ready") return paired;
  }
  const atRevision = git(["rev-parse", `${revision}:${path}`]);
  const onMain = git(["rev-parse", `${DRAFT_MAIN_REF}:${path}`]);
  if (atRevision.status !== 0 || onMain.status !== 0) return blocked("source-missing-on-main");
  return atRevision.stdout.trim() === onMain.stdout.trim()
    ? { state: "ready" }
    : blocked("source-stale");
}

export interface ReviewPorts {
  requests: () => ReviewRequest[];
  /** canonical custody (request digest 名の file と audit の `attempt_completed`) が検証した receipt だけを返す。 */
  terminalReceipt: (request: ReviewCustodyRequest) => ReviewReceipt | undefined;
}

/** L6 §2 の 3: exact revision に結合された有効な terminal `PASS` receipt (異 family) があるか。 */
export function checkReview(ports: ReviewPorts, ref: UpstreamRef): DraftReadiness {
  const mine = ports.requests().filter((r) => r.exactHead === ref.revision);
  if (mine.length === 0) return blocked("review-missing");
  const verdicts = new Set<string>();
  for (const request of mine) {
    const custody = request as unknown as ReviewCustodyRequest;
    if (!isStrictReviewRequest(custody)) continue;
    // 検証済みの当該 receipt だけを採用する。別 file の同じ key の receipt は読まない。
    const c = ports.terminalReceipt(custody);
    if (
      c === undefined ||
      c.kind !== "verdict" ||
      c.memoryId !== request.memoryId ||
      c.pr !== request.pr ||
      c.head !== ref.revision ||
      c.reviewRevision !== request.reviewRevision ||
      c.reviewerFamily === request.authorFamily
    )
      continue;
    if (c.verdict === "PASS") return { state: "ready" };
    verdicts.add(String(c.verdict));
  }
  return blocked(verdicts.size > 0 ? "review-not-pass" : "review-receipt-invalid");
}

/** 実 port。`repoRoot` の git と `.ut-tdd/review` を読む。 */
export function createDraftEvidencePorts(repoRoot: string, git?: GitRunner): DraftEvidencePorts {
  const run = git ?? createGitRunner(repoRoot);
  const review: ReviewPorts = {
    requests: () => loadReviewInputs(repoRoot).requests,
    terminalReceipt: (request) => {
      if (!hasTerminalReviewReceipt(repoRoot, request)) return undefined;
      const path = join(
        repoRoot,
        ".ut-tdd",
        "review",
        "receipts",
        `${reviewIdentityDigest(request)}.json`,
      );
      return JSON.parse(readFileSync(path, "utf8")) as ReviewReceipt;
    },
  };
  return {
    sourceCheck: (ref) => checkSource(run, ref),
    reviewCheck: (ref) => {
      try {
        return checkReview(review, ref);
      } catch {
        return unknown("review-unreadable");
      }
    },
  };
}
