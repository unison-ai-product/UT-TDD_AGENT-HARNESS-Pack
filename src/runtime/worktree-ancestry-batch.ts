/**
 * detached worktree の到達性を、worktree ごとの `merge-base --is-ancestor` の逐次起動ではなく
 * 一括の `rev-list` (保持 ref 全体の到達集合 + 残りの HEAD の存在確認) で求める (Issue #384)。
 * 一括で確定できない HEAD は `undefined` を返し、呼び出し側が従来の逐次判定へ戻す
 * (不達・欠損・読めない対象を「到達可能」にしない)。
 */
interface BatchGitCommand {
  cwd: string;
  args: readonly string[];
}

type BatchGitRunner = (command: BatchGitCommand) => { status: number | null; stdout: string };

export interface RetainedAncestryInput {
  repoRoot: string;
  refOids: readonly string[];
  headOids: readonly string[];
  runGit: BatchGitRunner;
}

export type AncestryVerdict = "reachable" | "unreachable";

export interface RetainedAncestryIndex {
  verdict(headOid: string): AncestryVerdict | undefined;
}

/** argv 長 (Windows の約 32K) に収めるための 1 回あたりの oid 数。 */
const OIDS_PER_CALL = 200;

function chunks(values: readonly string[]): string[][] {
  const out: string[][] = [];
  for (let index = 0; index < values.length; index += OIDS_PER_CALL) {
    out.push(values.slice(index, index + OIDS_PER_CALL));
  }
  return out;
}

function commitList(input: RetainedAncestryInput, oids: readonly string[]) {
  const args = ["rev-list", ...oids.map((oid) => `${oid}^{commit}`)];
  const result = input.runGit({ cwd: input.repoRoot, args });
  if (result.status !== 0) return undefined;
  return result.stdout.split(/\r?\n/).filter(Boolean);
}

function reachableFromRefs(input: RetainedAncestryInput): Set<string> | undefined {
  const reachable = new Set<string>();
  for (const part of chunks([...new Set(input.refOids.map((oid) => oid.toLowerCase()))])) {
    const commits = commitList(input, part);
    if (!commits) return undefined;
    for (const commit of commits) reachable.add(commit.toLowerCase());
  }
  return reachable;
}

export function buildRetainedAncestryIndex(
  input: RetainedAncestryInput,
): RetainedAncestryIndex | undefined {
  if (input.refOids.length === 0 || input.headOids.length === 0) return undefined;
  const reachable = reachableFromRefs(input);
  if (!reachable) return undefined;
  const heads = [...new Set(input.headOids.map((oid) => oid.toLowerCase()))];
  const present = new Set<string>();
  // 到達集合に無い HEAD は、HEAD 側の履歴を最後まで辿れる (祖先 commit の欠損が無い) ことを
  // 全履歴の rev-list で確かめてから不達と答える。--no-walk では祖先の欠損を見逃す。
  for (const part of chunks(heads.filter((head) => !reachable.has(head)))) {
    if (commitList(input, part)) {
      for (const head of part) present.add(head);
      continue;
    }
    // 欠損 HEAD / 祖先が 1 件混じると chunk 全体が失敗するため、失敗時だけ 1 件ずつ確かめる。
    if (part.length > 1) {
      for (const head of part) if (commitList(input, [head])) present.add(head);
    }
  }
  return {
    verdict(headOid: string): AncestryVerdict | undefined {
      const head = headOid.toLowerCase();
      if (reachable.has(head)) return "reachable";
      return present.has(head) ? "unreachable" : undefined;
    },
  };
}
