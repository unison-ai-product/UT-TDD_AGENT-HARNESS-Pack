/** trash・meta.json・監査ログ・lease・junction の FS 操作 (L6 §4 / §6.1 / §6.2)。 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { observeProcessIdentity } from "../../process-identity.ts";

export const TRASH_SUBPATH = ["ut-tdd-trash", "worktrees"] as const;
export const AUDIT_LOG_REL = join(".ut-tdd", "logs", "worktree-lifecycle.jsonl");
export const LEASE_REL = join(".ut-tdd", "state", "worktree-lease.json");
const ENTRY_NAME = /^\d{8}T\d{6}Z-[^/\\]+$/u;

export interface TrashMeta {
  readonly entry_id: string;
  readonly original_path: string;
  readonly branch: string | null;
  readonly head_oid: string;
  readonly moved_at: string;
  readonly reason: string;
  readonly index_ref_oid: string;
  readonly lease_evidence: "dead_pid" | "pid_reuse" | "none" | "undeterminable";
  readonly merged_clean: boolean;
  readonly content_evidence: {
    readonly tracked_content_digest: string;
    readonly non_ignored_set_digest: string;
    readonly index_tree_oid: string;
  };
  readonly dirty_file_count: number;
  readonly unmerged_commit_count: number;
}

export function trashRoot(commonDir: string): string {
  return join(commonDir, ...TRASH_SUBPATH);
}

export function isEntryName(name: string): boolean {
  return ENTRY_NAME.test(name) && !name.endsWith(".admin") && !name.endsWith(".meta.json");
}

export function entryTimestamp(now: string): string {
  return now.replace(/[-:]/gu, "").replace(/\.\d+Z$/u, "Z");
}

export function indexRefName(entryId: string): string {
  return `refs/ut-tdd/trash/${entryId}/index`;
}

export function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}

function isString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** 壊れている・欠けているときは例外 (呼び出し側は削除しない)。 */
export function readMeta(path: string): TrashMeta {
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const evidence = raw.content_evidence as Record<string, unknown> | undefined;
  const valid =
    isString(raw.entry_id) &&
    isString(raw.original_path) &&
    isString(raw.head_oid) &&
    isString(raw.moved_at) &&
    isString(raw.index_ref_oid) &&
    typeof raw.merged_clean === "boolean" &&
    typeof raw.dirty_file_count === "number" &&
    typeof raw.unmerged_commit_count === "number" &&
    evidence !== undefined &&
    isString(evidence.tracked_content_digest) &&
    isString(evidence.non_ignored_set_digest) &&
    isString(evidence.index_tree_oid);
  if (!valid) throw new Error(`trash_meta_invalid:${path}`);
  return raw as unknown as TrashMeta;
}

export function listTrashEntries(commonDir: string): string[] {
  const root = trashRoot(commonDir);
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((name) => name.endsWith(".meta.json"))
    .map((name) => name.slice(0, -".meta.json".length))
    .filter(isEntryName)
    .sort();
}

export interface AuditEvent {
  readonly at: string;
  readonly action: string;
  readonly branch: string | null;
  readonly worktree_path: string;
  readonly result: string;
  readonly reason?: string;
  readonly [key: string]: unknown;
}

/** 追記できなければ例外 (S10: 失敗したら物理操作をしない)。 */
export function assertAuditWritable(repositoryRoot: string): void {
  const path = join(repositoryRoot, AUDIT_LOG_REL);
  mkdirSync(join(repositoryRoot, ".ut-tdd", "logs"), { recursive: true });
  closeSync(openSync(path, "a"));
}

export function appendAudit(repositoryRoot: string, event: AuditEvent): void {
  mkdirSync(join(repositoryRoot, ".ut-tdd", "logs"), { recursive: true });
  appendFileSync(join(repositoryRoot, AUDIT_LOG_REL), `${JSON.stringify(event)}\n`, "utf8");
}

export function hasInventoryReceipt(repositoryRoot: string): boolean {
  const path = join(repositoryRoot, AUDIT_LOG_REL);
  if (!existsSync(path)) return false;
  return readFileSync(path, "utf8")
    .split(/\r?\n/u)
    .some((line) => {
      try {
        return (JSON.parse(line) as { action?: unknown }).action === "inventory_initialized";
      } catch {
        return false;
      }
    });
}

export type LeaseObservation =
  | { readonly state: "absent" }
  | { readonly state: "invalid" }
  | {
      readonly state: "valid";
      readonly pidAlive: boolean;
      readonly pidReused: boolean;
      readonly updatedAt: string;
      readonly startTimeMatches?: boolean;
    };

/** pid の生存と起動時刻を観測する。起動時刻が読めない生存 pid は生存として扱う。 */
export function readLease(worktreeDir: string): LeaseObservation {
  const path = join(worktreeDir, LEASE_REL);
  if (!existsSync(path)) return { state: "absent" };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const pid = raw.pid;
    const updatedAt = raw.updated_at;
    if (typeof pid !== "number" || !Number.isInteger(pid) || typeof updatedAt !== "string") {
      return { state: "invalid" };
    }
    const observed = observeProcessIdentity(pid);
    if (observed === null) return { state: "valid", pidAlive: false, pidReused: false, updatedAt };
    if (observed === "query_failed") {
      return { state: "valid", pidAlive: true, pidReused: false, updatedAt };
    }
    const recorded = raw.process_start_time;
    if (typeof recorded === "string" && recorded !== observed.startToken) {
      return {
        state: "valid",
        pidAlive: false,
        pidReused: true,
        updatedAt,
        startTimeMatches: false,
      };
    }
    return { state: "valid", pidAlive: true, pidReused: false, updatedAt };
  } catch {
    return { state: "invalid" };
  }
}

export interface FileMtime {
  readonly path: string;
  readonly mtime: string | "unreadable";
}

/** symlink / junction は辿らない。`.git` と `node_modules` の直下は除外しない (呼び出し側が選ぶ)。 */
export function scanFileMtimes(root: string, skipTopLevel: readonly string[] = []): FileMtime[] {
  const out: FileMtime[] = [];
  const visit = (dir: string, top: boolean): void => {
    let names: import("node:fs").Dirent[];
    try {
      names = readdirSync(dir, { withFileTypes: true });
    } catch {
      out.push({ path: dir, mtime: "unreadable" });
      return;
    }
    for (const entry of names) {
      const path = join(dir, entry.name);
      if (top && skipTopLevel.includes(entry.name.toLowerCase())) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) visit(path, false);
      else {
        try {
          out.push({ path, mtime: lstatSync(path).mtime.toISOString() });
        } catch {
          out.push({ path, mtime: "unreadable" });
        }
      }
    }
  };
  visit(root, true);
  return out;
}

export function latestMtime(files: readonly FileMtime[]): string | "unreadable" {
  let latest = 0;
  for (const file of files) {
    if (file.mtime === "unreadable") return "unreadable";
    latest = Math.max(latest, Date.parse(file.mtime));
  }
  return new Date(latest).toISOString();
}

export interface JunctionState {
  readonly path: string;
  readonly target: string;
}

/** node_modules が link ならリンク自体だけを外し、不在を確かめる。確かめられなければ例外。 */
export function detachNodeModulesLink(worktreeDir: string): JunctionState | undefined {
  const path = join(worktreeDir, "node_modules");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isSymbolicLink()) return undefined;
  const target = readlinkSync(path).replace(/^\\\\\?\\/u, "");
  try {
    rmdirSync(path);
  } catch {
    unlinkSync(path);
  }
  if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) {
    throw new Error("junction_unlink_failed");
  }
  return { path, target };
}

export function restoreNodeModulesLink(state: JunctionState | undefined): void {
  if (state === undefined || existsSync(state.path)) return;
  symlinkSync(state.target, state.path, process.platform === "win32" ? "junction" : "dir");
}
