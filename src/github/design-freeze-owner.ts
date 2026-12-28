import { parse as parseYaml } from "yaml";
import { frontmatterOf, namesIn } from "../lint/design-doc-owner.ts";
import { dualRootDirs, placedDocId } from "../shared/dual-root-docs.ts";
import {
  decodeUtf8,
  type GitCommandPort,
  GitDiffAdapterError,
  requirePath,
  resolveCommit,
  splitNul,
  validateCommitRef,
} from "./git-diff.ts";

/* L3 / L4 設計文書の freeze を owner 以外に許さない gate (AC-040 (b)、issue #2479)。
 * 契約: dev/docs/design/harness/L6-function-design/design-freeze-owner-gate.md
 * oracle: dev/docs/test-design/harness/L7-unit/L7-design-freeze-owner-gate-test-design.md (CANDIDATE-U-DFRZ-001〜012)
 */

export type DesignFreezeFamily = "claude" | "codex" | "unknown";

export type DesignFreezeOwnerCode =
  | "dfrz.owner_count_invalid"
  | "dfrz.family_unknown"
  | "dfrz.freezer_not_owner"
  | "dfrz.freeze_commit_unresolved";

export interface DesignFreezeTransition {
  path: string;
  /** frontmatter `owner:` の値 (配列は " / " で連結した文字列)。 */
  ownerText: string;
  /** owner の人数。frontmatter の元の値から数える (配列を連結した ownerText からは数えない)。省略時は ownerText から数える。 */
  ownerCount?: number;
  /** freeze を積んだ commit の本文。特定できなければ null。 */
  freezeCommitMessage: string | null;
}

export interface DesignFreezeOwnerFinding {
  path: string;
  code: DesignFreezeOwnerCode;
}

export interface DesignFreezeOwnerResult {
  ok: boolean;
  findings: DesignFreezeOwnerFinding[];
}

export interface DesignFreezeOwnerGateResult extends DesignFreezeOwnerResult {
  error?: { code: string; detail: string };
}

/** 旧配置 (docs/) と、再編後の新配置 (dev/docs/) の両方 (#2868)。 */
const HARNESS_DESIGN_ROOTS = dualRootDirs("docs/design/harness/");
const isScopedPath = (path: string): boolean =>
  HARNESS_DESIGN_ROOTS.some(
    (root) => path.startsWith(root) && /^L[34]-[^/]+\/.+\.md$/.test(path.slice(root.length)),
  );
const ZERO_OID = /^0+$/;

export function familyOfCommit(message: string): DesignFreezeFamily {
  const families = new Set<DesignFreezeFamily>();
  for (const line of trailerBlock(message)) {
    const match = /^co-authored-by:\s*(.*)$/i.exec(line);
    if (!match) continue;
    const value = match[1] ?? "";
    if (value.startsWith("Claude")) families.add("claude");
    else if (/^(Codex|OpenAI|GPT)/.test(value)) families.add("codex");
  }
  return families.size === 1 ? [...families][0] : "unknown";
}

/** 最後の段落 (trailer block) だけを見る。本文中に書かれた同じ行は trailer と数えない。 */
function trailerBlock(message: string): string[] {
  const paragraphs = message
    .replace(/\r\n/g, "\n")
    .trimEnd()
    .split(/\n\s*\n/);
  return (paragraphs.at(-1) ?? "").split("\n");
}

export function ownerFamily(ownerText: string): DesignFreezeFamily {
  const families = new Set<DesignFreezeFamily>();
  for (const match of ownerText.matchAll(/[(（]([^)）]*)[)）]/g)) {
    const word = (match[1] ?? "").trim().toLowerCase();
    if (word === "claude" || word === "codex") families.add(word);
  }
  return families.size === 1 ? [...families][0] : "unknown";
}

export function checkDesignFreezeOwner(input: {
  freezes: readonly DesignFreezeTransition[];
}): DesignFreezeOwnerResult {
  const seen = new Set<string>();
  const findings: DesignFreezeOwnerFinding[] = [];
  for (const freeze of input.freezes) {
    for (const code of findingCodesOf(freeze)) {
      const key = `${freeze.path}\0${code}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({ path: freeze.path, code });
    }
  }
  findings.sort((a, b) => a.path.localeCompare(b.path) || a.code.localeCompare(b.code));
  return { ok: findings.length === 0, findings };
}

function findingCodesOf(freeze: DesignFreezeTransition): DesignFreezeOwnerCode[] {
  if (freeze.freezeCommitMessage === null) return ["dfrz.freeze_commit_unresolved"];
  if ((freeze.ownerCount ?? namesIn(freeze.ownerText)) !== 1) return ["dfrz.owner_count_invalid"];
  const freezer = familyOfCommit(freeze.freezeCommitMessage);
  const owner = ownerFamily(freeze.ownerText);
  if (freezer === "unknown" || owner === "unknown") return ["dfrz.family_unknown"];
  return freezer === owner ? [] : ["dfrz.freezer_not_owner"];
}

/** merge-base..head の区間で、L3 / L4 文書を `status: confirmed` にした遷移を古い順に集める。 */
export function readDesignFreezes(
  git: GitCommandPort,
  baseRef: string,
  headRef: string,
): DesignFreezeTransition[] {
  validateCommitRef(baseRef);
  validateCommitRef(headRef);
  const base = resolveCommit(git, baseRef);
  const head = resolveCommit(git, headRef);
  const mergeBase = decodeUtf8(git.run(["merge-base", "--end-of-options", base, head])).trim();
  if (!/^[0-9a-f]{40,64}$/i.test(mergeBase))
    throw new GitDiffAdapterError("git-command-failed", "git merge-base returned no commit");
  const commits = decodeUtf8(
    git.run(["rev-list", "--reverse", "--topo-order", `${mergeBase}..${head}`]),
  )
    .split("\n")
    .filter((line) => line !== "");
  return commits.flatMap((commit) => freezesInCommit(git, commit));
}

interface RawChange {
  status: string;
  oldSha: string;
  newSha: string;
  from: string;
  to: string;
}

function freezesInCommit(git: GitCommandPort, commit: string): DesignFreezeTransition[] {
  // -m: merge commit は各 parent との差分を別々に出す (無指定だと空になり検査を素通りする)。
  const raw = git.run(["diff-tree", "-m", "--root", "--no-commit-id", "-r", "-M", "-z", commit]);
  const changes = parseRawChanges(splitNul(raw));
  // 本文が大きく変わった移動は rename にならず削除と追加に分かれる。移動元の status と比べるため、文書 ID で対にする。
  const deletedShas = new Map(
    changes.filter((c) => c.status === "D").map((c) => [placedDocId(c.from), c.oldSha]),
  );
  const transitions: DesignFreezeTransition[] = [];
  const seenPaths = new Set<string>();
  let message: string | undefined;
  for (const change of changes) {
    const scopedPath = [change.from, change.to].find(isScopedPath);
    if (scopedPath === undefined || change.status === "D" || seenPaths.has(scopedPath)) continue;
    const after = blobTextOf(git, change.newSha);
    const movedFrom = change.status === "A" ? deletedShas.get(placedDocId(change.to)) : undefined;
    const before = blobTextOf(git, movedFrom ?? change.oldSha);
    if (statusOf(after) !== "confirmed" || statusOf(before) === "confirmed") continue;
    seenPaths.add(scopedPath);
    message ??= decodeUtf8(git.run(["log", "-1", "--format=%B", commit]));
    transitions.push({
      path: scopedPath,
      ownerText: ownerTextOf(after),
      ownerCount: namesIn(frontmatterData(after)?.owner),
      freezeCommitMessage: message,
    });
  }
  return transitions;
}

function parseRawChanges(fields: readonly string[]): RawChange[] {
  const changes: RawChange[] = [];
  for (let index = 0; index < fields.length; ) {
    const header = /^:\d{6} \d{6} ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(fields[index++] ?? "");
    if (!header) throw new GitDiffAdapterError("git-diff-malformed", "unexpected diff-tree header");
    const [, oldSha = "", newSha = "", status = ""] = header;
    const renamed = status === "R" || status === "C";
    const from = requirePath(fields[index++]);
    const to = renamed ? requirePath(fields[index++]) : from;
    changes.push({ status, oldSha, newSha, from, to });
  }
  return changes;
}

function blobTextOf(git: GitCommandPort, sha: string): string | null {
  if (ZERO_OID.test(sha)) return null;
  return decodeUtf8(git.run(["cat-file", "blob", sha]));
}

function frontmatterData(text: string | null): Record<string, unknown> | null {
  const fm = text === null ? null : frontmatterOf(text);
  if (fm === null) return null;
  try {
    const data = parseYaml(fm) as unknown;
    return data !== null && typeof data === "object" ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function statusOf(text: string | null): string | null {
  const status = frontmatterData(text)?.status;
  return typeof status === "string" ? status.trim() : null;
}

function ownerTextOf(text: string | null): string {
  const owner = frontmatterData(text)?.owner;
  if (owner === undefined || owner === null) return "";
  if (Array.isArray(owner)) return owner.map((item) => String(item)).join(" / ");
  return String(owner);
}

/** design-protection の入口から呼ぶ。git が読めなければ fail-close (ok: false、error 付き)。 */
export function checkDesignFreezeOwnerGate(input: {
  baseRef: string;
  headRef: string;
  git: GitCommandPort;
}): DesignFreezeOwnerGateResult {
  try {
    return checkDesignFreezeOwner({
      freezes: readDesignFreezes(input.git, input.baseRef, input.headRef),
    });
  } catch (error) {
    if (!(error instanceof GitDiffAdapterError)) throw error;
    return { ok: false, findings: [], error: { code: error.code, detail: error.message } };
  }
}
