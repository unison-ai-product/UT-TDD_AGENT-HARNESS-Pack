import { execFileSync } from "node:child_process";
import { GH_COMMAND_TIMEOUT_MS, ghCommandEnv } from "../github/gh-command.ts";
import type { GitChange } from "../github/git-diff.ts";
import { type PocAdmissionFacts, readPocAdmissionFacts } from "../github/poc-merge-admission.ts";
import type { HoldFacts } from "./merge-hold.ts";
import { readGhHoldFacts } from "./merge-hold-github.ts";
import { type PolicyPrFacts, readGhPolicyFacts } from "./policy-gate-facts.ts";
import { GIT_TIMEOUT_MS, rethrowGitTimeout } from "./pr-merge-progress.ts";
import { readPullRequestChanges } from "./refactor-judgement-gate.ts";
import type { PrObservation } from "./review-dispatch.ts";

export interface MergeGateFacts extends PrObservation {
  /** 評価対象として取得した HEAD。adapter 内の二重観測がずれたら fail-close する。 */
  evaluatedHeadSha: string;
  /** L6 merge-gate-consumer §4: draft と競合は review の判定と独立に deny する。 */
  isDraft: boolean;
  mergeable: Mergeability;
}

const MERGEABILITIES = ["MERGEABLE", "CONFLICTING", "UNKNOWN"] as const;
type Mergeability = (typeof MERGEABILITIES)[number];

function isMergeability(value: unknown): value is Mergeability {
  return (MERGEABILITIES as readonly unknown[]).includes(value);
}

/** 読めない値は通さない。`UNKNOWN` は GitHub の計算待ちで、再実行すれば通りうる。 */
export function draftConflictDenyReasons(facts: MergeGateFacts): string[] {
  if (typeof facts.isDraft !== "boolean" || !isMergeability(facts.mergeable)) {
    return ["gh PR facts invalid"];
  }
  return [
    ...(facts.isDraft ? ["draft"] : []),
    ...(facts.mergeable === "CONFLICTING" ? ["conflicting"] : []),
    ...(facts.mergeable === "UNKNOWN" ? ["mergeable_unknown"] : []),
  ];
}

export interface GhPrMergePorts {
  getPullRequest: (pr: number) => MergeGateFacts;
  getPullRequestChanges: (pr: number) => GitChange[];
  mergePullRequest: (pr: number, headSha: string) => void;
  reconcileMerge?: (pr: number, approvedHead: string) => MergeReconciliation;
  checkBaselineConflict?: (repoRoot: string, headSha: string) => string | null;
  readMergeCommitTree?: (pr: number) => string | null;
  /** PR の author と、この merge を実行する admitter の GitHub login。取得できない値は null。 */
  readAdmission: (pr: number) => AdmissionIdentity;
  /** hold ラベルの事実 (#2477)。必須。省略は型で許さない。 */
  readHoldFacts: (pr: number) => HoldFacts;
  /** Harness Policy Guard 段 B (#2556) の事実: PR の変更 path と、merge する head の status。 */
  readPolicyFacts: (pr: number, headSha: string) => PolicyPrFacts;
  /** PoC admission (#2470、AC-027 (a)(b)) の事実。必須。省略は型で許さず、実行時も deny する。 */
  readPocAdmissionFacts: (pr: number) => PocAdmissionFacts;
}

export interface AdmissionIdentity {
  author: string | null;
  admitter: string | null;
}

type MergeReconciliation = { ok: true } | { ok: false; reason: string };

interface GhPrView {
  headRefOid?: unknown;
  state?: unknown;
  statusCheckRollup?: unknown;
  isDraft?: unknown;
  mergeable?: unknown;
}

type ExecFileSync = typeof execFileSync;

interface RollupEntry {
  __typename?: unknown;
  workflowName?: unknown;
  name?: unknown;
  context?: unknown;
  conclusion?: unknown;
  state?: unknown;
  detailsUrl?: unknown;
  startedAt?: unknown;
}

function checkRunId(entry: RollupEntry): string | undefined {
  if (typeof entry.detailsUrl !== "string") return undefined;
  // L6 §2: GitHub Actions job URL だけを URL の構造として解析する。
  let url: URL;
  try {
    url = new URL(entry.detailsUrl);
  } catch {
    return undefined;
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== "github.com" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    return undefined;
  }
  if (entry.detailsUrl !== `https://github.com${url.pathname}` || url.pathname.includes("%")) {
    return undefined;
  }
  return /^\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/job\/\d+$/.exec(url.pathname)?.[1];
}

/** 同じ check 名の重複から最新 run だけを選ぶ。順序を決められなければ undefined。 */
function pickLatestRunEntry(group: RollupEntry[]): RollupEntry | undefined {
  const startedByRun = new Map<string, { time: number; entries: RollupEntry[] }>();
  for (const entry of group) {
    const runId = checkRunId(entry);
    const time = typeof entry.startedAt === "string" ? Date.parse(entry.startedAt) : Number.NaN;
    if (
      entry.__typename !== "CheckRun" ||
      typeof entry.workflowName !== "string" ||
      entry.workflowName === "" ||
      runId === undefined ||
      Number.isNaN(time)
    ) {
      return undefined;
    }
    const current = startedByRun.get(runId);
    if (current) {
      current.time = Math.min(current.time, time);
      current.entries.push(entry);
    } else {
      startedByRun.set(runId, { time, entries: [entry] });
    }
  }
  if (startedByRun.size < 2) return undefined;
  const runs = [...startedByRun.values()].sort((a, b) => b.time - a.time);
  const [latest, next] = runs;
  if (latest === undefined || next === undefined) return undefined;
  if (latest.time === next.time || latest.entries.length !== 1) return undefined;
  return latest.entries[0];
}

// CheckRun は conclusion、commit status (StatusContext) は state で判定する。どちらでもない entry (未知の __typename を含む) は非 green (#2598)。
function isGreenEntry(entry: RollupEntry): boolean {
  if (entry.__typename === "StatusContext") return entry.state === "SUCCESS";
  if (entry.__typename === "CheckRun") return entry.conclusion === "SUCCESS";
  return false;
}

function evaluateChecksGreen(rollup: unknown[]): boolean {
  if (rollup.length === 0) return false;
  const groups = new Map<string, RollupEntry[]>();
  for (const raw of rollup) {
    if (raw === null || typeof raw !== "object") return false;
    const entry = raw as RollupEntry;
    const name = typeof entry.name === "string" ? entry.name : entry.context;
    const key = JSON.stringify([
      typeof entry.workflowName === "string" ? entry.workflowName : "",
      typeof name === "string" ? name : "",
    ]);
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  for (const group of groups.values()) {
    const selected = group.length === 1 ? group[0] : pickLatestRunEntry(group);
    if (!selected || !isGreenEntry(selected)) return false;
  }
  return true;
}

function readGhView(pr: number, runGh: ExecFileSync): Omit<MergeGateFacts, "evaluatedHeadSha"> {
  const raw = runGh(
    "gh",
    ["pr", "view", String(pr), "--json", "headRefOid,state,statusCheckRollup,isDraft,mergeable"],
    { encoding: "utf8", timeout: GH_COMMAND_TIMEOUT_MS, env: ghCommandEnv(process.env) },
  );
  const parsed = JSON.parse(raw) as GhPrView;
  if (
    typeof parsed.headRefOid !== "string" ||
    !["OPEN", "MERGED", "CLOSED"].includes(parsed.state as string) ||
    !Array.isArray(parsed.statusCheckRollup) ||
    typeof parsed.isDraft !== "boolean" ||
    !isMergeability(parsed.mergeable)
  ) {
    throw new Error("gh PR facts invalid");
  }
  return {
    pr,
    headSha: parsed.headRefOid,
    state: parsed.state as MergeGateFacts["state"],
    checksGreen: evaluateChecksGreen(parsed.statusCheckRollup),
    isDraft: parsed.isDraft,
    mergeable: parsed.mergeable,
  };
}

function readGhFacts(pr: number, runGh: ExecFileSync): MergeGateFacts {
  const observed = readGhView(pr, runGh);
  const evaluated = readGhView(pr, runGh);
  return {
    ...observed,
    state: evaluated.state,
    checksGreen: evaluated.checksGreen,
    isDraft: evaluated.isDraft,
    mergeable: evaluated.mergeable,
    evaluatedHeadSha: evaluated.headSha,
  };
}

function isFullOid(value: unknown): value is string {
  return typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value);
}

function reconcileGhMerge(
  pr: number,
  approvedHead: string,
  runGh: ExecFileSync,
): MergeReconciliation {
  const options = {
    encoding: "utf8" as const,
    timeout: GH_COMMAND_TIMEOUT_MS,
    env: ghCommandEnv(process.env),
  };
  const view = JSON.parse(
    runGh("gh", ["pr", "view", String(pr), "--json", "state,mergeCommit"], options),
  ) as { state?: unknown; mergeCommit?: { oid?: unknown } | null } | null;

  if (view?.state === "OPEN" || view?.state === "CLOSED") {
    return { ok: false, reason: `pr_state_${view.state}` };
  }
  if (view?.state !== "MERGED") return { ok: false, reason: "pr_state_invalid" };

  const oid = view.mergeCommit?.oid;
  if (!isFullOid(oid)) return { ok: false, reason: "merge_commit_oid_invalid" };

  // gh expands owner and repo in the same repository context as the PR command.
  const commit = JSON.parse(
    runGh("gh", ["api", `repos/{owner}/{repo}/git/commits/${oid}`], options),
  ) as { sha?: unknown; parents?: unknown } | null;
  if (!isFullOid(commit?.sha) || commit.sha.toLowerCase() !== oid.toLowerCase()) {
    return { ok: false, reason: "merge_commit_oid_mismatch" };
  }
  if (!Array.isArray(commit.parents)) return { ok: false, reason: "merge_commit_parents_invalid" };

  const parents = commit.parents.map((parent: { sha?: unknown } | null) => parent?.sha);
  if (!parents.every(isFullOid)) return { ok: false, reason: "merge_commit_parents_invalid" };
  if (!parents.some((parent) => parent.toLowerCase() === approvedHead.toLowerCase())) {
    return { ok: false, reason: "approved_head_not_direct_parent" };
  }
  return { ok: true };
}

function readGhMergeCommitTree(pr: number, runGh: ExecFileSync): string {
  const raw = runGh("gh", ["pr", "view", String(pr), "--json", "mergeCommit"], {
    encoding: "utf8",
    timeout: GH_COMMAND_TIMEOUT_MS,
    env: ghCommandEnv(process.env),
  });
  const parsed = JSON.parse(raw) as { mergeCommit?: { oid?: unknown } | null };
  const mergeCommitSha = parsed.mergeCommit?.oid;
  if (typeof mergeCommitSha !== "string" || !/^[0-9a-f]{40,64}$/i.test(mergeCommitSha)) {
    throw new Error("merge_commit_sha_unavailable");
  }
  // merge は完了済みなので、ここの git が遅くても結果は MERGED のまま残す。timeout は例外で返し、
  // 呼び出し側 (buildMergedPreview) が postMergeTreeError に記録する (Issue #2191)。
  let treeSha: string;
  try {
    runGh("git", ["fetch", "origin", mergeCommitSha], {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_TIMEOUT_MS.fetch,
    });
    treeSha = String(
      runGh("git", ["rev-parse", `${mergeCommitSha}^{tree}`], {
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: GIT_TIMEOUT_MS.local,
      }),
    ).trim();
  } catch (error) {
    return rethrowGitTimeout(error, "post_merge_fetch");
  }
  if (!/^[0-9a-f]{40,64}$/i.test(treeSha)) throw new Error("merge_commit_tree_sha_invalid");
  return treeSha;
}

function readGhAdmission(pr: number, runGh: ExecFileSync): AdmissionIdentity {
  const login = (raw: unknown): string | null => {
    const value = String(raw).trim();
    return value === "" ? null : value;
  };
  let author: string | null = null;
  let admitter: string | null = null;
  try {
    const view = JSON.parse(
      String(
        runGh("gh", ["pr", "view", String(pr), "--json", "author"], {
          encoding: "utf8",
          timeout: GH_COMMAND_TIMEOUT_MS,
          env: ghCommandEnv(process.env),
        }),
      ),
    ) as { author?: { login?: unknown } | null };
    author = typeof view.author?.login === "string" ? login(view.author.login) : null;
  } catch {
    author = null;
  }
  try {
    admitter = login(
      runGh("gh", ["api", "user", "--jq", ".login"], {
        encoding: "utf8",
        timeout: GH_COMMAND_TIMEOUT_MS,
        env: ghCommandEnv(process.env),
      }),
    );
  } catch {
    admitter = null;
  }
  return { author, admitter };
}

export function createGhPrMergePorts(
  dependencies: { execFileSync?: ExecFileSync } = {},
): GhPrMergePorts {
  const runGh = dependencies.execFileSync ?? execFileSync;
  return {
    getPullRequest: (pr) => readGhFacts(pr, runGh),
    getPullRequestChanges: (pr) => readPullRequestChanges(pr, runGh),
    mergePullRequest: (pr, headSha) => {
      runGh("gh", ["pr", "merge", String(pr), "--merge", "--match-head-commit", headSha], {
        stdio: "inherit",
        timeout: GH_COMMAND_TIMEOUT_MS,
        env: ghCommandEnv(process.env),
      });
    },
    reconcileMerge: (pr, approvedHead) => reconcileGhMerge(pr, approvedHead, runGh),
    readMergeCommitTree: (pr) => readGhMergeCommitTree(pr, runGh),
    readAdmission: (pr) => readGhAdmission(pr, runGh),
    readHoldFacts: (pr) => readGhHoldFacts(pr, runGh),
    readPolicyFacts: (pr, headSha) => readGhPolicyFacts(pr, headSha, runGh),
    readPocAdmissionFacts: (pr) => readPocAdmissionFacts(pr, runGh),
  };
}
