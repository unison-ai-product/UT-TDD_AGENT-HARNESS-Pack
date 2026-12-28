/**
 * 回収 (reap): worktree を trash へ同一 volume の rename で移す (L6 §6.2、L7 U-WTLIFE-051/054/060/061/062)。
 * 削除も copy もしない。`git worktree remove` / `rm -rf` / `git branch -d` は使わない。
 */
import { cpSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { deriveMergedClean } from "../domain/auto-purge.ts";
import { decideBranchReap } from "../domain/branch-reap.ts";
import {
  type ByteCheck,
  checkBytesAgainstHead,
  computeContentEvidence,
  withIndexCopy,
} from "../infrastructure/content-evidence.ts";
import { FIXTURE_IDENTITY, git, gitLine, gitRaw, gitTest } from "../infrastructure/git-exec.ts";
import {
  appendAudit,
  assertAuditWritable,
  detachNodeModulesLink,
  entryTimestamp,
  indexRefName,
  type JunctionState,
  readLease,
  restoreNodeModulesLink,
  type TrashMeta,
  trashRoot,
  writeJsonAtomic,
} from "../infrastructure/trash-store.ts";
import { ReapError, type ValidatedTarget, validateTarget } from "./reap-target.ts";

export { ReapError } from "./reap-target.ts";

export interface ReapWorktreeInput {
  readonly fixtureRoot: string;
  readonly repositoryRoot: string;
  readonly targetPath: string;
  readonly state: "merged" | "stale" | "reaped";
  readonly record: { readonly mergedAt: string };
  readonly now: string;
}

const ZERO_OID = "0000000000000000000000000000000000000000";

interface Observation {
  readonly headOid: string;
  readonly mergedClean: boolean;
  readonly dirtyFileCount: number;
  readonly unmergedCommitCount: number;
  readonly byteCheck: ByteCheck;
}

function observe(t: ValidatedTarget, indexFile: string, headOid: string): Observation {
  const opts = { cwd: t.target };
  const headInOriginMain = gitTest(["merge-base", "--is-ancestor", headOid, "origin/main"], opts);
  // 観測で実 index を書き換えない (status の opportunistic refresh を止める)。
  const statusOpts = { cwd: t.target, env: { GIT_OPTIONAL_LOCKS: "0" } };
  const statusPorcelain = git(["status", "--porcelain", "--untracked-files=all"], statusOpts);
  const lsFilesV = git(["ls-files", "-v"], opts);
  const byteCheck = checkBytesAgainstHead({
    commonDir: t.commonDir,
    workTree: t.target,
    indexFile,
    headOid,
  });
  // 実 byte・index tree・非 ignored 集合が HEAD と一致したか (L6 §6.2(4))。観測できなければ false。
  const derived = deriveMergedClean({
    headInOriginMain,
    statusPorcelain,
    lsFilesV,
    contentEqualsHead: byteCheck.matchesHead,
  });
  const unmerged = Number(gitLine(["rev-list", "--count", `origin/main..${headOid}`], opts));
  return {
    headOid,
    mergedClean: derived.mergedClean && byteCheck.matchesHead,
    dirtyFileCount: Math.max(derived.dirtyFileCount, byteCheck.mismatchPaths.length),
    unmergedCommitCount: Number.isFinite(unmerged) ? unmerged : -1,
    byteCheck,
  };
}

/** 実 index の byte コピーに write-tree し、保護 ref を create-only で作る。失敗は回収拒否。 */
function createIndexRef(
  t: ValidatedTarget,
  indexFile: string,
  entry: { readonly entryId: string; readonly headOid: string },
) {
  const { entryId, headOid } = entry;
  try {
    return withIndexCopy(indexFile, (copy) => {
      const env = { ...FIXTURE_IDENTITY, GIT_INDEX_FILE: copy };
      const tree = gitLine(["write-tree"], { cwd: t.target, env });
      const commit = gitLine(["commit-tree", tree, "-p", headOid, "-m", `index of ${entryId}`], {
        cwd: t.target,
        env,
      });
      git(["update-ref", indexRefName(entryId), commit, ZERO_OID], { cwd: t.primary });
      return { tree, commit };
    });
  } catch {
    throw new ReapError("error:index_ref_failed");
  }
}

function deleteIndexRef(t: ValidatedTarget, entryId: string, oid: string): void {
  gitRaw(["update-ref", "-d", indexRefName(entryId), oid], { cwd: t.primary });
}

function leaseEvidence(target: string): TrashMeta["lease_evidence"] {
  const lease = readLease(target);
  if (lease.state === "absent") return "none";
  if (lease.state === "invalid") return "undeterminable";
  if (lease.pidAlive) throw new ReapError("lease_alive");
  return lease.pidReused ? "pid_reuse" : "dead_pid";
}

function primaryNodeModulesPresent(t: ValidatedTarget): boolean {
  return existsSync(join(t.primary, "node_modules"));
}

function moveToTrash(t: ValidatedTarget, entryId: string, trash: string): string {
  const trashPath = join(trash, entryId);
  const adminCopy = join(trash, `${entryId}.admin`);
  if (existsSync(trashPath) || existsSync(adminCopy)) throw new ReapError("error:trash_exists");
  mkdirSync(trash, { recursive: true });
  try {
    cpSync(t.adminDir, adminCopy, { recursive: true, errorOnExist: true, force: false });
  } catch {
    throw new ReapError("error:admin_copy_failed");
  }
  try {
    renameSync(t.target, trashPath);
  } catch (error) {
    // 自分が作った admin のコピーだけを戻す (worktree 本体には触れない)。
    rmSync(adminCopy, { recursive: true, force: true });
    const code = (error as NodeJS.ErrnoException).code;
    throw new ReapError(code === "EXDEV" ? "cross_volume" : "error:rename_failed");
  }
  return trashPath;
}

function reapBranch(t: ValidatedTarget, obs: Observation): string {
  if (t.branch === null) return "kept:detached";
  const ref = `refs/heads/${t.branch}`;
  const opts = { cwd: t.primary };
  const tip = gitRaw(["rev-parse", "--verify", "-q", ref], opts);
  if (tip.status !== 0) return "kept:no_branch";
  const reRead = gitLine(["rev-parse", "--verify", ref], opts);
  const decision = decideBranchReap({
    branch: t.branch,
    mergedClean: obs.mergedClean,
    tipOid: tip.stdout.trim(),
    reReadTipOid: reRead,
    tipInOriginMain: gitTest(["merge-base", "--is-ancestor", reRead, "origin/main"], opts),
  });
  if (decision.action === "keep") return `kept:${decision.reason}`;
  git(decision.args, opts);
  return "deleted";
}

export async function reapWorktree(input: ReapWorktreeInput): Promise<void> {
  const t = validateTarget(input);
  const trash = trashRoot(t.commonDir);
  const entryId = `${entryTimestamp(input.now)}-${t.name}`;
  assertAuditWritable(t.primary);
  const fetched = gitRaw(["fetch", "--quiet", "origin"], { cwd: t.primary });
  if (fetched.status !== 0) throw new ReapError("error:fetch_failed");

  const lease = leaseEvidence(t.target);
  const nodeModulesBefore = primaryNodeModulesPresent(t);
  const headOid = gitLine(["rev-parse", "HEAD"], { cwd: t.target });
  const indexRaw = gitLine(["rev-parse", "--git-path", "index"], { cwd: t.target });
  const indexFile = isAbsolute(indexRaw) ? indexRaw : resolve(t.target, indexRaw);
  let junction: JunctionState | undefined;
  let refOid: string | undefined;
  try {
    junction = detachNodeModulesLink(t.target);
    const obs = observe(t, indexFile, headOid);
    const evidence = computeContentEvidence({
      commonDir: t.commonDir,
      workTree: t.target,
      indexFile,
      headOid,
    });
    const ref = createIndexRef(t, indexFile, { entryId, headOid });
    refOid = ref.commit;
    const trashPath = moveToTrash(t, entryId, trash);
    const meta: TrashMeta = {
      entry_id: entryId,
      original_path: input.targetPath,
      branch: t.branch,
      head_oid: headOid,
      moved_at: input.now,
      reason: `${input.state}:${input.record.mergedAt}`,
      index_ref_oid: ref.commit,
      lease_evidence: lease,
      merged_clean: obs.mergedClean,
      content_evidence: {
        tracked_content_digest: evidence.trackedDigest,
        non_ignored_set_digest: evidence.untrackedDigest,
        index_tree_oid: ref.tree,
      },
      dirty_file_count: obs.dirtyFileCount,
      unmerged_commit_count: obs.unmergedCommitCount,
    };
    finishAfterMove(t, input, { trashPath, trash, meta, obs, nodeModulesBefore });
  } catch (error) {
    if (!(error instanceof PostMoveError)) {
      // rename 前の失敗は何も変えない: junction を戻し、作った保護 ref を expected-oid つきで消す。
      if (refOid !== undefined) deleteIndexRef(t, entryId, refOid);
      restoreNodeModulesLink(junction);
    }
    throw error instanceof PostMoveError ? new ReapError(error.message) : error;
  }
}

class PostMoveError extends Error {}

/** rename 後の工程。失敗しても trash の実体は残し、戻せる状態で error を記録する。 */
function finishAfterMove(
  t: ValidatedTarget,
  input: ReapWorktreeInput,
  moved: {
    readonly trashPath: string;
    readonly trash: string;
    readonly meta: TrashMeta;
    readonly obs: Observation;
    readonly nodeModulesBefore: boolean;
  },
): void {
  const { trashPath, trash, meta, obs, nodeModulesBefore } = moved;
  const audit = (result: string, reason?: string) =>
    appendAudit(t.primary, {
      at: input.now,
      action: "trashed",
      branch: t.branch,
      worktree_path: input.targetPath,
      result,
      ...(reason === undefined ? {} : { reason }),
    });
  try {
    writeJsonAtomic(join(trash, `${meta.entry_id}.meta.json`), meta);
    git(["worktree", "prune"], { cwd: t.primary });
  } catch (error) {
    audit("error", `post_rename_failed:${(error as Error).message}`);
    throw new PostMoveError("error:post_rename_failed");
  }
  const branchResult = reapBranch(t, obs);
  audit("trashed", `branch:${branchResult};trash:${trashPath}`);
  if (nodeModulesBefore && !primaryNodeModulesPresent(t)) {
    throw new PostMoveError("error:primary_node_modules_missing");
  }
}
