import { execFileSync } from "node:child_process";
import { GH_COMMAND_TIMEOUT_MS, ghCommandEnv } from "./gh-command.ts";

/** Pack PR の取得結果と tag の解決結果。欠落は undefined のまま渡し、純関数が拒否する。 */
export interface PackMergeGateFacts {
  pr: number;
  tag: string;
  prState?: string;
  baseRef?: string;
  headSha?: string;
  mergeSha?: string;
  tagTargetSha?: string;
  /** PR head (承認済み C2) の親の数。承認済み C2 は単独の親 C1 を持つ。 */
  headParentCount?: number;
  /** PR head (C2) が Pack main の祖先 (または一致) か。 */
  headOnMain?: boolean;
}

export type PackMergeGateReason =
  | "facts_unavailable"
  | "pr_not_merged"
  | "base_not_main"
  | "head_sha_invalid"
  | "tag_unresolved"
  | "tag_not_pr_head"
  | "pr_head_not_single_parent"
  | "pr_head_not_on_main";

/** 公開記録に残す証跡。成功と失敗の両方で返す。 */
export interface PackMergeGateEvidence {
  pr: number;
  tag: string;
  mergeSha: string | null;
  headSha: string | null;
  tagTargetSha: string | null;
}

export type PackMergeGateDecision =
  | { ok: true; evidence: PackMergeGateEvidence }
  | { ok: false; reason: PackMergeGateReason; evidence: PackMergeGateEvidence };

const OID_RE = /^[0-9a-f]{40}$/i;
const oid = (value: string | undefined): string | null =>
  value !== undefined && OID_RE.test(value) ? value.toLowerCase() : null;

/** L6 hosted-pack-release-acceptance「Pack PR の merge 照合」。tag は承認済み C2 (PR head) を指す。I/O を持たない純関数。 */
export function evaluatePackMergeGate(facts: PackMergeGateFacts): PackMergeGateDecision {
  const mergeSha = oid(facts.mergeSha);
  const headSha = oid(facts.headSha);
  const tagTargetSha = oid(facts.tagTargetSha);
  const evidence = { pr: facts.pr, tag: facts.tag, mergeSha, headSha, tagTargetSha };
  const deny = (reason: PackMergeGateReason): PackMergeGateDecision => ({
    ok: false,
    reason,
    evidence,
  });
  if (!Number.isInteger(facts.pr) || facts.pr <= 0 || facts.prState === undefined) {
    return deny("facts_unavailable");
  }
  if (facts.prState !== "MERGED") return deny("pr_not_merged");
  if (facts.baseRef !== "main") return deny("base_not_main");
  if (headSha === null) return deny("head_sha_invalid");
  if (tagTargetSha === null) return deny("tag_unresolved");
  if (tagTargetSha !== headSha) return deny("tag_not_pr_head");
  if (facts.headParentCount !== 1) return deny("pr_head_not_single_parent");
  // squash / rebase は head を書き換えるので C2 が main から到達できず、ここで拒否される。
  if (facts.headOnMain !== true) return deny("pr_head_not_on_main");
  return { ok: true, evidence };
}

type ExecFileSync = typeof execFileSync;

export interface PackMergeGateInput {
  repo: string;
  pr: number;
  tag: string;
}

function ghJson(runGh: ExecFileSync, args: string[]): Record<string, unknown> {
  const raw = runGh("gh", args, {
    encoding: "utf8",
    timeout: GH_COMMAND_TIMEOUT_MS,
    env: ghCommandEnv(process.env),
    windowsHide: true,
  });
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null) throw new Error("gh_json_invalid");
  return parsed as Record<string, unknown>;
}

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** tag ref から最終 commit SHA を解決する。注釈付き tag は tag object を辿る (最大 3 段)。 */
function resolveTagTarget(runGh: ExecFileSync, repo: string, tag: string): string | undefined {
  const ref = ghJson(runGh, ["api", `repos/${repo}/git/ref/tags/${encodeURIComponent(tag)}`]);
  let object = ref.object as { type?: unknown; sha?: unknown } | undefined;
  for (let depth = 0; depth < 3 && object?.type === "tag"; depth += 1) {
    const sha = str(object.sha);
    if (sha === undefined) return undefined;
    object = ghJson(runGh, ["api", `repos/${repo}/git/tags/${sha}`]).object as typeof object;
  }
  return object?.type === "commit" ? str(object.sha) : undefined;
}

/** GitHub (Pack repo) から facts を読み、純関数へ渡す薄い adapter。例外は全て fail-close。 */
export function checkPackMergeGate(
  input: PackMergeGateInput,
  runGh: ExecFileSync = execFileSync,
): PackMergeGateDecision {
  try {
    const { repo, pr, tag } = input;
    const view = ghJson(runGh, [
      "pr",
      "view",
      String(pr),
      "--repo",
      repo,
      "--json",
      "state,baseRefName,headRefOid,mergeCommit",
    ]);
    const mergeSha = str((view.mergeCommit as { oid?: unknown } | null | undefined)?.oid);
    const tagTargetSha = resolveTagTarget(runGh, repo, tag);
    const headSha = str(view.headRefOid);
    let headOnMain = false;
    let headParentCount: number | undefined;
    if (oid(headSha) !== null) {
      const cmp = ghJson(runGh, ["api", `repos/${repo}/compare/main...${headSha}`]);
      headOnMain = cmp.status === "identical" || cmp.status === "behind";
      const commit = ghJson(runGh, ["api", `repos/${repo}/git/commits/${headSha}`]);
      if (Array.isArray(commit.parents)) headParentCount = commit.parents.length;
    }
    return evaluatePackMergeGate({
      pr,
      tag,
      prState: str(view.state),
      baseRef: str(view.baseRefName),
      headSha,
      mergeSha,
      tagTargetSha,
      headParentCount,
      headOnMain,
    });
  } catch {
    return {
      ok: false,
      reason: "facts_unavailable",
      evidence: { pr: input.pr, tag: input.tag, mergeSha: null, headSha: null, tagTargetSha: null },
    };
  }
}
