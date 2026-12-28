/**
 * 自動 purge: trash の実体削除 (L6 §6.3、L7 U-WTLIFE-052/059/062)。
 * 判定は純粋関数 evaluateAutoPurge。ここは facts の観測と、許可されたときの削除だけを行う。
 */
import { existsSync, lstatSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { evaluateAutoPurge, type PurgeDenyReason, type TrashFacts } from "../domain/auto-purge.ts";
import { computeContentEvidence, flagsPresent } from "../infrastructure/content-evidence.ts";
import { gitLine, gitRaw } from "../infrastructure/git-exec.ts";
import {
  appendAudit,
  assertAuditWritable,
  detachNodeModulesLink,
  indexRefName,
  isEntryName,
  latestMtime,
  readLease,
  readMeta,
  scanFileMtimes,
  type TrashMeta,
  trashRoot,
} from "../infrastructure/trash-store.ts";

export interface PurgeInput {
  readonly repositoryRoot: string;
  readonly commonDir: string;
  readonly entryId: string;
  readonly now: string;
}

export type PurgeOutcome =
  | { readonly purged: true; readonly refCleanup: "deleted" | "error" }
  | {
      readonly purged: false;
      readonly reason: PurgeDenyReason | "error";
      readonly needsConfirmation: boolean;
    };

const denied = (reason: PurgeDenyReason | "error", needsConfirmation = false): PurgeOutcome => ({
  purged: false,
  reason,
  needsConfirmation,
});

/** trash 配下の直下エントリだけを許可する (path traversal・link を拒否)。 */
function resolveEntryPaths(commonDir: string, entryId: string) {
  if (!isEntryName(entryId)) throw new Error("purge_entry_invalid");
  const root = trashRoot(commonDir);
  const entry = join(root, entryId);
  const stat = lstatSync(entry);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("purge_entry_invalid");
  if (resolve(dirname(realpathSync.native(entry))) !== resolve(realpathSync.native(root))) {
    throw new Error("purge_entry_invalid");
  }
  return {
    entry,
    admin: join(root, `${entryId}.admin`),
    metaPath: join(root, `${entryId}.meta.json`),
  };
}

function observeFacts(
  meta: TrashMeta,
  paths: ReturnType<typeof resolveEntryPaths>,
  commonDir: string,
): TrashFacts {
  const lease = readLease(paths.entry);
  const stored = {
    trackedDigest: meta.content_evidence.tracked_content_digest,
    untrackedDigest: meta.content_evidence.non_ignored_set_digest,
    indexTreeOid: meta.content_evidence.index_tree_oid,
  };
  const base = {
    mergedClean: meta.merged_clean,
    movedAt: meta.moved_at,
    latestMtime: latestMtime(scanFileMtimes(paths.entry, [".git"])),
    lease:
      lease.state === "valid"
        ? { state: "valid" as const, pidAlive: lease.pidAlive }
        : { state: lease.state },
    stored,
  };
  // 実 byte を再計算する (mtime は偽装できるので必ず通す)。index は byte コピーに write-tree する。
  let current = stored;
  // flag は digest / index tree に出ないので別に観測する。観測できなければ true (fail-close)。
  let flagsAppearedAfterReap = true;
  if (meta.merged_clean) {
    const evidenceInput = {
      commonDir,
      workTree: paths.entry,
      indexFile: join(paths.admin, "index"),
      headOid: meta.head_oid,
    };
    flagsAppearedAfterReap = flagsPresent(evidenceInput);
    current = computeContentEvidence(evidenceInput);
    // index_ref_oid^{tree} とも等しいこと。
    const refTree = gitRaw(["rev-parse", `${meta.index_ref_oid}^{tree}`], { cwd: commonDir });
    if (refTree.status !== 0 || refTree.stdout.trim() !== stored.indexTreeOid) {
      current = { ...current, indexTreeOid: `ref-tree-mismatch:${refTree.stdout.trim()}` };
    }
  }
  return { ...base, current, flagsAppearedAfterReap };
}

export function autoPurgeEntry(input: PurgeInput): PurgeOutcome {
  let paths: ReturnType<typeof resolveEntryPaths>;
  let meta: TrashMeta;
  try {
    paths = resolveEntryPaths(input.commonDir, input.entryId);
    meta = readMeta(paths.metaPath);
  } catch {
    return denied("error", true);
  }
  let facts: TrashFacts;
  try {
    facts = observeFacts(meta, paths, input.commonDir);
  } catch {
    return denied("error", true);
  }
  const verdict = evaluateAutoPurge(facts, input.now);
  const audit = (result: string, reason?: string) =>
    appendAudit(input.repositoryRoot, {
      at: input.now,
      action: "purged",
      branch: meta.branch,
      worktree_path: meta.original_path,
      result,
      ...(reason === undefined ? {} : { reason }),
    });
  if (!verdict.allow) {
    // 削除しない。content_changed などは監査ログへ「purge 要確認」の根拠を残す。
    if (verdict.reason === "content_changed") audit("error", "error:content_changed");
    return denied(verdict.reason, verdict.needsConfirmation === true);
  }
  try {
    assertAuditWritable(input.repositoryRoot);
    detachNodeModulesLink(paths.entry);
    if (
      existsSync(join(paths.entry, "node_modules")) &&
      lstatSync(join(paths.entry, "node_modules")).isSymbolicLink()
    ) {
      return denied("error", true);
    }
    rmSync(paths.entry, { recursive: true, force: true });
    rmSync(paths.admin, { recursive: true, force: true });
    rmSync(paths.metaPath, { force: true });
  } catch {
    return denied("error", true);
  }
  // 実体の削除後にだけ、index 保護 ref を expected-oid つきで消す。
  const ref = gitRaw(["update-ref", "-d", indexRefName(meta.entry_id), meta.index_ref_oid], {
    cwd: input.commonDir,
  });
  const refCleanup = ref.status === 0 ? "deleted" : "error";
  audit("purged", refCleanup === "error" ? "error:index_ref_cleanup_failed" : undefined);
  return { purged: true, refCleanup };
}

export function commonDirOfRepository(repositoryRoot: string): string {
  const raw = gitLine(["rev-parse", "--git-common-dir"], { cwd: repositoryRoot });
  return realpathSync.native(resolve(repositoryRoot, raw));
}
