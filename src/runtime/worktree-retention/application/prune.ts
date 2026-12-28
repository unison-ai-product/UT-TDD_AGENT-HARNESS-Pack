/**
 * `ut-tdd worktree prune` の本体 (L6 §5)。既定は dry-run。`--apply` のときだけ reap と自動 purge を実行する。
 * 判定は純粋関数 (evaluateReap / evaluateAutoPurge / planRun) を使い、dry-run と apply で同じ判定を共有する。
 * 範囲外 (後続): 保持記録の書き込み (T0)、`--purge-confirmed`、#426 inventory receipt の作成。
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { evaluateReap, type ReapFacts } from "../domain/index.ts";
import { planRun } from "../domain/plan-run.ts";
import { gitLine, gitRaw, gitTest } from "../infrastructure/git-exec.ts";
import {
  hasInventoryReceipt,
  listTrashEntries,
  readLease,
  readMeta,
  scanFileMtimes,
  trashRoot,
} from "../infrastructure/trash-store.ts";
import { autoPurgeEntry, commonDirOfRepository } from "./purge-trash.ts";
import { reapWorktree } from "./reap-worktree.ts";

export interface PruneOptions {
  readonly repositoryRoot: string;
  /** 回収対象の親 (既定 C:/dev)。 */
  readonly canonicalRoot: string;
  readonly apply: boolean;
  readonly now: string;
  readonly callerCwd: string;
  readonly limit?: number;
}

export interface PruneReport {
  readonly blocked?: string;
  readonly reapable: string[];
  readonly denied: { path: string; reason: string }[];
  readonly retained: string[];
  readonly purgeDue: string[];
  readonly purgeNeedsConfirmation: {
    id: string;
    originalPath: string;
    movedAt: string;
    dirtyFileCount: number;
    unmergedCommitCount: number;
  }[];
  readonly applied: { kind: "reap" | "purge"; target: string; result: string }[];
  readonly deferred: { reap: number; purge: number };
}

const DAY_MS = 86_400_000;

type Records = Record<string, unknown>;

/** 保持記録。壊れていれば「保持が有る」として何も動かさない (undefined を返す)。 */
function readRetention(repositoryRoot: string): Records | undefined {
  const path = join(repositoryRoot, ".ut-tdd", "state", "worktree-retention.json");
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Records)
      : undefined;
  } catch {
    return undefined;
  }
}

interface Candidate {
  readonly path: string;
  readonly branch: string | null;
}

function listCandidates(repositoryRoot: string): Candidate[] {
  const out = gitLine(["worktree", "list", "--porcelain"], { cwd: repositoryRoot });
  const result: Candidate[] = [];
  let path: string | undefined;
  let branch: string | null = null;
  const flush = () => {
    if (path !== undefined) result.push({ path, branch });
    path = undefined;
    branch = null;
  };
  for (const line of out.split(/\r?\n/u)) {
    if (line.startsWith("worktree ")) {
      flush();
      path = line.slice("worktree ".length);
    } else if (line.startsWith("branch refs/heads/"))
      branch = line.slice("branch refs/heads/".length);
  }
  flush();
  return result.slice(1); // 先頭は primary checkout
}

function reapFacts(c: Candidate, o: PruneOptions): ReapFacts {
  const lease = readLease(c.path);
  const files = scanFileMtimes(c.path, [".git", "node_modules"]);
  return {
    targetPath: c.path,
    primary: false,
    registered: true,
    canonicalRoot: o.canonicalRoot,
    callerCwd: o.callerCwd,
    now: o.now,
    lease:
      lease.state === "valid"
        ? {
            state: "valid",
            pidAlive: lease.pidAlive,
            updatedAt: lease.updatedAt,
            ...(lease.startTimeMatches === undefined
              ? {}
              : { startTimeMatches: lease.startTimeMatches }),
          }
        : { state: lease.state },
    worktreeFiles: files.map((f) => ({ path: f.path, mtime: f.mtime })),
  };
}

function classifyWorktrees(o: PruneOptions, records: Records, report: Mutable<PruneReport>) {
  const reapable: Candidate[] = [];
  for (const c of listCandidates(o.repositoryRoot)) {
    if (c.branch !== null && c.branch in records) {
      report.retained.push(c.path);
      continue;
    }
    let head: string;
    let merged: boolean;
    try {
      head = gitLine(["rev-parse", "HEAD"], { cwd: c.path });
      merged = gitTest(["merge-base", "--is-ancestor", head, "origin/main"], {
        cwd: o.repositoryRoot,
      });
    } catch {
      report.denied.push({ path: c.path, reason: "activity_unknown" });
      continue;
    }
    if (!merged) {
      report.denied.push({ path: c.path, reason: "not_merged" });
      continue;
    }
    const verdict = evaluateReap(reapFacts(c, o), undefined, { state: "merged", now: o.now });
    if (verdict.allow) reapable.push(c);
    else report.denied.push({ path: c.path, reason: verdict.reason });
  }
  return reapable;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

function classifyTrash(o: PruneOptions, commonDir: string, report: Mutable<PruneReport>): string[] {
  const due: string[] = [];
  for (const id of listTrashEntries(commonDir)) {
    try {
      const meta = readMeta(join(trashRoot(commonDir), `${id}.meta.json`));
      const age = Date.parse(o.now) - Date.parse(meta.moved_at);
      if (!(age >= 14 * DAY_MS)) continue;
      if (meta.merged_clean) due.push(id);
      else {
        report.purgeNeedsConfirmation.push({
          id,
          originalPath: meta.original_path,
          movedAt: meta.moved_at,
          dirtyFileCount: meta.dirty_file_count,
          unmergedCommitCount: meta.unmerged_commit_count,
        });
      }
    } catch {
      // 読めない meta は削除しない。確認が要るものとして id だけ出す。
      report.purgeNeedsConfirmation.push({
        id,
        originalPath: "unreadable",
        movedAt: "unreadable",
        dirtyFileCount: -1,
        unmergedCommitCount: -1,
      });
    }
  }
  return due;
}

export async function runPrune(o: PruneOptions): Promise<PruneReport> {
  const report: Mutable<PruneReport> = {
    reapable: [],
    denied: [],
    retained: [],
    purgeDue: [],
    purgeNeedsConfirmation: [],
    applied: [],
    deferred: { reap: 0, purge: 0 },
  };
  const records = readRetention(o.repositoryRoot);
  if (records === undefined) return { ...report, blocked: "retention_unreadable" };
  const fetched = gitRaw(["fetch", "--quiet", "origin"], { cwd: o.repositoryRoot });
  if (fetched.status !== 0) return { ...report, blocked: "fetch_failed" };

  const commonDir = commonDirOfRepository(o.repositoryRoot);
  const reapCandidates = classifyWorktrees(o, records, report);
  const purgeCandidates = classifyTrash(o, commonDir, report);
  report.reapable = reapCandidates.map((c) => c.path);
  report.purgeDue = purgeCandidates;
  const plan = planRun({ reap: reapCandidates, purge: purgeCandidates }, { limit: o.limit });
  report.deferred = { reap: plan.deferred.reap.length, purge: plan.deferred.purge.length };
  if (!o.apply) return report;
  if (!hasInventoryReceipt(o.repositoryRoot))
    return { ...report, blocked: "inventory_receipt_missing" };

  const root = realpathSync.native(resolve(o.canonicalRoot));
  for (const c of plan.run.reap) {
    try {
      await reapWorktree({
        fixtureRoot: root,
        repositoryRoot: o.repositoryRoot,
        targetPath: c.path,
        state: "merged",
        record: { mergedAt: o.now },
        now: o.now,
      });
      report.applied.push({ kind: "reap", target: c.path, result: "trashed" });
    } catch (error) {
      report.applied.push({ kind: "reap", target: c.path, result: (error as Error).message });
    }
  }
  for (const id of plan.run.purge) {
    const outcome = autoPurgeEntry({
      repositoryRoot: o.repositoryRoot,
      commonDir,
      entryId: id,
      now: o.now,
    });
    report.applied.push({
      kind: "purge",
      target: id,
      result: outcome.purged ? "purged" : `denied:${outcome.reason}`,
    });
  }
  return report;
}
