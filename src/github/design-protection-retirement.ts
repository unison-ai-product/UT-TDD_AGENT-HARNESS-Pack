import { placedDocId } from "../shared/dual-root-docs.ts";
import {
  decodeUtf8,
  type GitChange,
  type GitCommandPort,
  GitDiffAdapterError,
} from "./git-diff.ts";

/* 機能退役 PR の分類 (Issue #1084)。
 * 契約: dev/docs/design/harness/L6-function-design/design-protection-retirement.md
 * oracle: dev/docs/test-design/harness/L7-unit/L7-design-protection-retirement-test-design.md (CANDIDATE-U-DPROT-067〜076)
 */

export type RetirementReasonCode =
  | "retire-unsupported-violation"
  | "retire-protected-added"
  | "retire-protected-renamed"
  | "retire-added-line"
  | "retire-id-mismatch"
  | "retire-no-id"
  | "retire-read-failed";

export interface RetirementReason {
  code: RetirementReasonCode;
  path?: string;
  detail?: string;
}

export interface RetirementResult {
  evaluated: true;
  removedIds: string[];
  reasons: RetirementReason[];
}

const DECLARATION = /^[a-z]+\(retire\)!?: /;
const NOTE = /^> 退役済み \(#\d+\): [^。.\n]{1,60}$/u;
// src/lint/oracle-test-trace.ts の ORACLE_ID と同じ形。CANDIDATE- 接頭辞は数えるときに外す。
const ORACLE_ID =
  /(?<![A-Z0-9-])(?:CANDIDATE-)?((?:U|IT|ST|P|M)-[A-Z0-9]+(?:-[A-Z0-9]+)*-[0-9]{2,3})(?![A-Z0-9-])/g;
const LOOSE_ID = "(U|IT|ST|P|M)-[A-Z0-9-]*[0-9]{2,3}";

interface RetirementInput {
  git: GitCommandPort;
  mergeBase: string;
  headCommit: string;
  changes: readonly GitChange[];
  violations: readonly { code: string; path: string }[];
  protectedPrefixes: readonly string[];
}

/** 宣言が無い (または読めない) ときは null。あるときは §3・§4 の判定結果を返す。 */
export function evaluateRetirement(
  input: RetirementInput,
): { ok: boolean; result: RetirementResult } | null {
  if (!readsDeclaration(input)) return null;
  const reasons: RetirementReason[] = [];
  let removedIds: string[] = [];
  try {
    reasons.push(...structureReasons(input));
    const ids = idReasons(input);
    reasons.push(...ids.reasons);
    removedIds = ids.removed;
  } catch {
    reasons.push({ code: "retire-read-failed" });
  }
  return { ok: reasons.length === 0, result: { evaluated: true, removedIds, reasons } };
}

function readsDeclaration(input: RetirementInput): boolean {
  try {
    const out = decodeUtf8(
      input.git.run([
        "log",
        "--no-merges",
        "--format=%s",
        "-z",
        "--end-of-options",
        `${input.mergeBase}..${input.headCommit}`,
      ]),
    );
    return out.split("\0").some((subject) => DECLARATION.test(subject));
  } catch {
    return false;
  }
}

function isProtected(path: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => path.startsWith(prefix));
}

function structureReasons(input: RetirementInput): RetirementReason[] {
  const reasons: RetirementReason[] = [];
  for (const violation of input.violations) {
    if (violation.code === "implementation-moved-out")
      reasons.push({ code: "retire-unsupported-violation", path: violation.path });
  }
  for (const change of input.changes) {
    if (change.kind === "added" && isProtected(change.path, input.protectedPrefixes))
      reasons.push({ code: "retire-protected-added", path: change.path });
    else if (
      change.kind === "renamed" &&
      (isProtected(change.from, input.protectedPrefixes) ||
        isProtected(change.path, input.protectedPrefixes))
    )
      reasons.push({ code: "retire-protected-renamed", path: change.path });
    else if (change.kind === "modified" && isProtected(change.path, input.protectedPrefixes)) {
      if (addedLines(input, change.path).some((line) => !NOTE.test(line)))
        reasons.push({ code: "retire-added-line", path: change.path });
    }
  }
  return reasons.sort(
    (a, b) =>
      REASON_CODE_ORDER.indexOf(a.code) - REASON_CODE_ORDER.indexOf(b.code) ||
      compareBytes(a.path ?? "", b.path ?? ""),
  );
}

/** L6 §5 の理由 code 表の並び。 */
const REASON_CODE_ORDER: readonly RetirementReasonCode[] = [
  "retire-unsupported-violation",
  "retire-protected-added",
  "retire-protected-renamed",
  "retire-added-line",
  "retire-id-mismatch",
  "retire-no-id",
  "retire-read-failed",
];

function compareBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function addedLines(input: RetirementInput, path: string): string[] {
  const diff = decodeUtf8(
    input.git.run([
      "diff",
      "-U0",
      "--no-color",
      "--no-ext-diff",
      "--no-renames",
      "--text",
      input.mergeBase,
      input.headCommit,
      "--",
      path,
    ]),
  );
  const lines: string[] = [];
  let inHunk = false;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("@@")) inHunk = true;
    else if (inHunk && raw.startsWith("+")) lines.push(raw.slice(1).replace(/\r$/, ""));
  }
  return lines;
}

function idReasons(input: RetirementInput): { removed: string[]; reasons: RetirementReason[] } {
  validateDualDocAliases(input, input.mergeBase);
  validateDualDocAliases(input, input.headCommit);
  const docsBase = idsAt(input, {
    commit: input.mergeBase,
    pathspec: "docs/test-design",
    skipNotes: false,
  });
  const docsHead = idsAt(input, {
    commit: input.headCommit,
    pathspec: "docs/test-design",
    skipNotes: true,
  });
  const testsBase = idsAt(input, { commit: input.mergeBase, pathspec: "tests", skipNotes: false });
  const testsHead = idsAt(input, { commit: input.headCommit, pathspec: "tests", skipNotes: false });
  const docsGone = minus(docsBase, docsHead);
  const testsGone = minus(testsBase, testsHead);
  if (docsGone.length === 0 && testsGone.length === 0)
    return { removed: [], reasons: [{ code: "retire-no-id" }] };
  const onlyDocs = minus(docsGone, testsGone);
  const onlyTests = minus(testsGone, docsGone);
  if (onlyDocs.length === 0 && onlyTests.length === 0) return { removed: docsGone, reasons: [] };
  const detail = `docs のみ消えた: [${onlyDocs.join(", ")}]; tests のみ消えた: [${onlyTests.join(", ")}]`;
  return { removed: docsGone, reasons: [{ code: "retire-id-mismatch", detail }] };
}

/** Both physical roots may contain a logical document only when their blob OIDs agree. */
function validateDualDocAliases(input: RetirementInput, commit: string): void {
  const output = decodeUtf8(
    input.git.run([
      "ls-tree",
      "-r",
      "-z",
      "--full-tree",
      commit,
      "--",
      "docs/test-design",
      "dev/docs/test-design",
    ]),
  );
  const byId = new Map<string, { oid: string; path: string }>();
  for (const entry of output.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    if (tab < 0) throw new Error("malformed ls-tree entry");
    const [mode, type, oid] = entry.slice(0, tab).split(" ");
    const path = entry.slice(tab + 1);
    if (!/^[0-7]{6}$/.test(mode ?? "") || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(oid ?? ""))
      throw new Error("malformed ls-tree object entry");
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) continue;
    const id = placedDocId(path);
    const previous = byId.get(id);
    if (previous && previous.oid !== oid)
      throw new Error(`dual_root_doc_conflict: ${id} (${previous.path} != ${path})`);
    byId.set(id, { oid, path });
  }
}

function minus(left: readonly string[], right: readonly string[]): string[] {
  const exclude = new Set(right);
  return left.filter((id) => !exclude.has(id));
}

interface IdScope {
  commit: string;
  pathspec: string;
  skipNotes: boolean;
}

/** commit の tree にある oracle ID。head 側の docs は退役注記の行を数えない。 */
function idsAt(input: RetirementInput, scope: IdScope): string[] {
  const { commit, pathspec, skipNotes } = scope;
  let out: string;
  try {
    out = decodeUtf8(
      input.git.run([
        "grep",
        "-h",
        "-I",
        "--no-color",
        "-E",
        "-e",
        LOOSE_ID,
        commit,
        "--",
        pathspec,
        ...(pathspec === "docs/test-design"
          ? ["dev/docs/test-design"]
          : pathspec === "tests"
            ? ["dev/tests"]
            : []),
      ]),
    );
  } catch (error) {
    // git grep は一致が無いと status 1 で終わる。それは空であり失敗ではない。
    if (error instanceof GitDiffAdapterError && error.exitStatus === 1) return [];
    throw error;
  }
  const ids = new Set<string>();
  for (const line of out.split("\n")) {
    if (skipNotes && NOTE.test(line.replace(/\r$/, ""))) continue;
    for (const match of line.matchAll(ORACLE_ID)) if (match[1]) ids.add(match[1]);
  }
  return [...ids].sort();
}
