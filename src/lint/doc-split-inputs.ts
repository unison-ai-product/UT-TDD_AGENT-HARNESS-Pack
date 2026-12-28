/**
 * doc-split gate の I/O adapter (issue #1032)。
 * 契約: dev/docs/design/harness/L6-function-design/doc-split-gate.md §5 / §7 / §8.1。
 * 読み取りだけを行い、harness.db にも `.ut-tdd/` にも書かない。読めない入力は fail-close の finding にする。
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isHarnessSourceCheckout } from "../git/hooks-path.ts";
import {
  listVModelDocPaths,
  resolveVModelRoots,
  selectVModelRoots,
  type VModelRoots,
} from "../shared/design-root.ts";
import { placedDocId, resolveUniqueDualRootDoc } from "../shared/dual-root-docs.ts";
import { boundedGit, fileAtCommit, mergeBaseCommit, showAtCommit } from "./bounded-git.ts";
import {
  analyzeDocSplit,
  classifyDoc,
  compareDocSplitFindings,
  type DocRename,
  type DocSplitBaseline,
  type DocSplitFinding,
  type DocSplitSource,
  docSplitFinding,
  measureDoc,
  parseDocSplitBaseline,
} from "./doc-split.ts";

export const DOC_SPLIT_BASELINE_PATH = "docs/governance/doc-split-baseline.json";

export function loadDocSplitSources(repoRoot: string): {
  sources: DocSplitSource[];
  unreadable: string[];
} {
  if (!existsSync(repoRoot)) return { sources: [], unreadable: [repoRoot] };
  // 走査 root は L6 doc-split-gate.md §2 / consumer-doc-split.md §2 のとおり resolveVModelRoots で決める (#2876)。
  const roots = resolveVModelRoots(repoRoot);
  const sources: DocSplitSource[] = [];
  const unreadable: string[] = [];
  for (const root of new Set([roots.designRoot, roots.testDesignRoot])) {
    let paths: string[];
    try {
      paths = listVModelDocPaths(repoRoot, root);
    } catch {
      unreadable.push(root);
      continue;
    }
    for (const path of paths) {
      try {
        sources.push({ path, text: readFileSync(join(repoRoot, path), "utf8") });
      } catch {
        unreadable.push(path);
      }
    }
  }
  return { sources, unreadable };
}

/**
 * commit の tree での V-model root。resolveVModelRoots と同じ候補と順で、commit に実在する root を選ぶ。
 * root を移動する変更でも、比較元の path を比較元の root で分類するために使う (doc-split-gate.md §2 / §5、#2876)。
 * git が読めなければ作業木の root を返す (読み取り失敗は各 loader が unreadable にする)。
 */
export function rootsAtCommit(repoRoot: string, commit: string): VModelRoots {
  let failed = false;
  const roots = selectVModelRoots((path) => {
    const listed = boundedGit(repoRoot, ["ls-tree", "--name-only", commit, "--", path], "ls_tree");
    if (listed === null) failed = true;
    return (listed ?? "").trim() !== "";
  });
  return failed ? resolveVModelRoots(repoRoot) : roots;
}

export function loadPreviousDocSplitBaseline(
  repoRoot: string,
): { kind: "found"; baseline: DocSplitBaseline } | { kind: "absent" } | { kind: "unreadable" } {
  const commit = mergeBaseCommit(repoRoot);
  if (commit === null) return { kind: "unreadable" };
  const text = showAtCommit(repoRoot, commit, DOC_SPLIT_BASELINE_PATH);
  if (text === "absent") return { kind: "absent" };
  const baseline =
    text === null ? null : parseDocSplitBaseline(text, rootsAtCommit(repoRoot, commit));
  return baseline === null ? { kind: "unreadable" } : { kind: "found", baseline };
}

export function loadMergeBaseMeasures(
  repoRoot: string,
  paths: readonly string[],
): { kind: "found"; measures: DocSplitBaseline } | { kind: "unreadable" } {
  const commit = mergeBaseCommit(repoRoot);
  if (commit === null) return { kind: "unreadable" };
  const roots = rootsAtCommit(repoRoot, commit);
  const measures: Record<string, { lines: number; responsibilities: number | null }> = {};
  for (const path of paths) {
    const file = fileAtCommit(repoRoot, commit, path);
    if (file === null) return { kind: "unreadable" };
    if (file === "absent") continue;
    // 種別は比較元の path と比較元の root で決める。
    const { lines, responsibilities } = measureDoc(file, roots);
    measures[path] = { lines, responsibilities };
  }
  return { kind: "found", measures };
}

/** `diff --name-status -z` の出力を、R の組と D・A の path に分ける。C は数えない。 */
function parseNameStatus(output: string) {
  const renames: DocRename[] = [];
  const deleted: string[] = [];
  const added: string[] = [];
  const fields = output.split("\0");
  for (let index = 0; index < fields.length && fields[index] !== ""; ) {
    const status = fields[index];
    const paired = status.startsWith("R") || status.startsWith("C");
    if (status.startsWith("R")) renames.push({ from: fields[index + 1], to: fields[index + 2] });
    if (status === "D") deleted.push(fields[index + 1]);
    if (status === "A") added.push(fields[index + 1]);
    index += paired ? 3 : 2;
  }
  return { renames, deleted, added };
}

/** 文書 ID ごとの path。同じ ID の path が 2 件以上ある ID は null。 */
function uniqueByDocId(paths: readonly string[]): Map<string, string | null> {
  const byId = new Map<string, string | null>();
  for (const path of paths) {
    const id = placedDocId(path);
    byId.set(id, byId.has(id) ? null : path);
  }
  return byId;
}

/** 削除と追加で文書 ID が 1 対 1 に一致する組 (L6 §2)。 */
function samePlacedDocPairs(deleted: readonly string[], added: readonly string[]): DocRename[] {
  const targets = uniqueByDocId(added);
  return [...uniqueByDocId(deleted)].flatMap(([id, from]) => {
    const to = targets.get(id);
    return from && to ? [{ from, to }] : [];
  });
}

export function loadRenamedDocs(
  repoRoot: string,
): { kind: "found"; renames: DocRename[] } | { kind: "unreadable" } {
  const commit = mergeBaseCommit(repoRoot);
  if (commit === null) return { kind: "unreadable" };
  const output = boundedGit(repoRoot, ["diff", "-M", "--name-status", "-z", commit], "diff");
  if (output === null) return { kind: "unreadable" };
  const roots = resolveVModelRoots(repoRoot);
  const previousRoots = rootsAtCommit(repoRoot, commit);
  const { renames, deleted, added } = parseNameStatus(output);
  return {
    kind: "found",
    renames: [...renames, ...samePlacedDocPairs(deleted, added)].filter(
      ({ from, to }) =>
        classifyDoc(from, previousRoots) !== null || classifyDoc(to, roots) !== null,
    ),
  };
}

const baseUnreadable = (reason: string): DocSplitFinding =>
  docSplitFinding(DOC_SPLIT_BASELINE_PATH, "doc-split-baseline-base-unreadable", reason);

/** 作業木の baseline。ファイルが無ければ空、読めない・解釈できなければ null。 */
function loadCurrentBaseline(repoRoot: string): DocSplitBaseline | null {
  try {
    // 本体は旧・新の 1 か所から読む。両方にあれば例外になり、解釈できない baseline として扱う。
    const found = isHarnessSourceCheckout(repoRoot)
      ? resolveUniqueDualRootDoc(repoRoot, DOC_SPLIT_BASELINE_PATH)
      : null;
    const path = join(repoRoot, found ?? DOC_SPLIT_BASELINE_PATH);
    if (!existsSync(path)) return {};
    return parseDocSplitBaseline(readFileSync(path, "utf8"), resolveVModelRoots(repoRoot));
  } catch {
    return null;
  }
}

function previousDocSplitRoots(repoRoot: string): VModelRoots {
  const commit = mergeBaseCommit(repoRoot);
  return commit === null ? resolveVModelRoots(repoRoot) : rootsAtCommit(repoRoot, commit);
}

export function checkDocSplit(repoRoot: string): {
  messages: string[];
  ok: boolean;
  findings: DocSplitFinding[];
} {
  const adapterFindings: DocSplitFinding[] = [];
  const loaded = loadDocSplitSources(repoRoot);
  for (const path of loaded.unreadable) {
    adapterFindings.push(docSplitFinding(path, "doc-split-input-unreadable", "unreadable"));
  }
  const current = loadCurrentBaseline(repoRoot);
  if (current === null) {
    adapterFindings.push(
      docSplitFinding(DOC_SPLIT_BASELINE_PATH, "doc-split-input-unreadable", "baseline"),
    );
  }
  const baseline = current ?? {};
  const previous = loadPreviousDocSplitBaseline(repoRoot);
  if (previous.kind === "unreadable") adapterFindings.push(baseUnreadable("previous-baseline"));
  let mergeBaseMeasures: DocSplitBaseline | null = null;
  if (previous.kind === "absent") {
    const measured = loadMergeBaseMeasures(repoRoot, Object.keys(baseline));
    if (measured.kind === "found") mergeBaseMeasures = measured.measures;
    else adapterFindings.push(baseUnreadable("merge-base-measures"));
  }
  const renamed = loadRenamedDocs(repoRoot);
  if (renamed.kind === "unreadable") adapterFindings.push(baseUnreadable("renames"));

  const result = analyzeDocSplit({
    sources: loaded.sources,
    baseline,
    previousBaseline: previous.kind === "found" ? previous.baseline : null,
    mergeBaseMeasures,
    renames: renamed.kind === "found" ? renamed.renames : [],
    roots: resolveVModelRoots(repoRoot),
    previousRoots: previousDocSplitRoots(repoRoot),
  });
  const findings = [...result.findings, ...adapterFindings].sort(compareDocSplitFindings);
  const { checked, over, stale } = result.summary;
  return {
    messages: [
      ...findings.map((item) => item.message),
      `checked=${checked} over=${over} stale=${stale} baseline=${result.summary.baseline}`,
    ],
    ok: findings.length === 0,
    findings,
  };
}
