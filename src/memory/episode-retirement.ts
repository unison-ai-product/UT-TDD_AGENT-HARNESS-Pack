/**
 * 閉じた PR / issue に紐づくエピソードを archive へ移す (memory.md §4.2、issue #963)。
 * 移動であって削除ではない。消すのは派生 index (harness.db) の行だけで、本文は archive に残る。
 */
import { createHash } from "node:crypto";
import { appendFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadProjectIdentityFromHead } from "../kernel/project-identity.ts";
import { ensureDir, pathExistsNoFollow, readRegularFileSync } from "../shared/fs.ts";
import {
  classifyMemoryDirectory,
  type GitHubStatusResolver,
  type MemoryEpisodeCounts,
  type RetirableEpisode,
} from "./episode-classification.ts";
import {
  assertSafeArchiveParents,
  canonicalMainRepositoryRoot,
  type EpisodeManifestState,
  episodeDestinationPath,
  failRecovery,
  isUtcIsoTimestamp,
  loadEpisodeManifest,
  MEMORY_EPISODE_MANIFEST_RELATIVE,
  MEMORY_EPISODE_MANIFEST_SCHEMA,
  MemoryArchiveFailure,
  type MemoryArchiveFailureReason,
  type MemoryEpisodeArchiveEvent,
  memorySourcePath,
  type PendingEpisode,
  readEpisodeManifestText,
} from "./episode-manifest.ts";

export type MemoryArchiveCheckpointPoint =
  | "beforeIntentAppend"
  | "afterIntentAppendBeforeRename"
  | "afterRenameBeforeDbDelete"
  | "afterDbDeleteBeforeDoneAppend";

export interface MemoryEpisodeRetirable {
  memory_id: string;
  source_path: string;
  lifecycle_source: "declared" | "inferred";
  bound_to: string[];
}

export interface MemoryEpisodeMove {
  memory_id: string;
  source_path: string;
  destination_path: string;
  sha256: string;
}

export interface RetireMemoryEpisodesResult {
  ok: true;
  dryRun: boolean;
  total: number;
  counts: MemoryEpisodeCounts;
  retirable: MemoryEpisodeRetirable[];
  moved: MemoryEpisodeMove[];
}

export interface RetireMemoryEpisodesFailure {
  ok: false;
  reason: MemoryArchiveFailureReason;
}

export interface MemoryArchiveDbPort {
  inspectEntry(input: { memoryId: string; sourcePath: string; contentHash: string }): {
    status: "match" | "row_absent" | "row_mismatch" | "schema_unready";
  };
  deleteEntryRow(input: { memoryId: string; sourcePath: string }): { deleted: number };
}

export interface RetireMemoryEpisodesPorts {
  resolveGitHubStatus?: GitHubStatusResolver;
  db: MemoryArchiveDbPort;
  checkpoint?: (input: {
    point: MemoryArchiveCheckpointPoint;
    memoryId: string;
    sourcePath: string;
    destinationPath: string;
    sha256: string;
  }) => void;
}

class MemoryArchiveCheckpointThrown extends Error {
  readonly original: unknown;

  constructor(original: unknown) {
    super("memory archive checkpoint threw");
    this.original = original;
  }
}

/** 移動 1 件分。`stage` は再開する位置で、`new` は intent の追記から始める。 */
interface PlannedMove {
  event: MemoryEpisodeArchiveEvent;
  stage: "new" | "rename" | "db_delete";
  rowPresent: boolean;
}

/** 新規に選んだ 1 件を検査する。衝突や索引の不一致は、何も書く前に conflict とする。 */
function planNewMove(
  episode: RetirableEpisode,
  input: {
    repoRoot: string;
    nowISO: string;
    manifest: EpisodeManifestState;
    db: MemoryArchiveDbPort;
  },
): PlannedMove {
  const { repoRoot, nowISO, manifest, db } = input;
  const memoryId = episode.entry.memory_id;
  if (manifest.archivedIds.has(memoryId)) failRecovery();
  const sourcePath = memorySourcePath(repoRoot, episode.name);
  const destinationPath = episodeDestinationPath(nowISO.slice(0, 7), episode.name);
  if (pathExistsNoFollow(resolve(repoRoot, destinationPath))) failRecovery();
  const contentHash = episode.entry.content_hash;
  if (db.inspectEntry({ memoryId, sourcePath, contentHash }).status !== "match") failRecovery();
  return {
    stage: "new",
    rowPresent: true,
    event: {
      schema: MEMORY_EPISODE_MANIFEST_SCHEMA,
      state: "intent",
      memory_id: memoryId,
      source_path: sourcePath,
      destination_path: destinationPath,
      sha256: episode.sha256,
      bytes: episode.bytes,
      bound_to: episode.boundTo,
      selection_basis: {
        kind: "memory-episode-closure/v1",
        lifecycle_source: episode.lifecycleSource,
        closed_evidence: episode.closedEvidence,
      },
      recorded_at: nowISO,
    },
  };
}

/** 中断した退避の再開位置を決める。行が無くてよいのは、移動後 (DB 削除済み) に止まったときだけ。 */
function planPendingMove(
  pending: PendingEpisode,
  tracked: ReadonlySet<string>,
  db: MemoryArchiveDbPort,
): PlannedMove {
  const { event, stage, contentHash } = pending;
  if (stage === "rename" && tracked.has(event.source_path.split("/").at(-1) ?? "")) failRecovery();
  const { status } = db.inspectEntry({
    memoryId: event.memory_id,
    sourcePath: event.source_path,
    contentHash,
  });
  if (status !== "match" && !(status === "row_absent" && stage === "db_delete")) failRecovery();
  return { event, stage, rowPresent: status === "match" };
}

function assertSourceUnchanged(repoRoot: string, event: MemoryEpisodeArchiveEvent): void {
  const file = readRegularFileSync(resolve(repoRoot, event.source_path), { rejectSymlink: true });
  if (
    file.kind !== "file" ||
    createHash("sha256").update(file.bytes).digest("hex") !== event.sha256 ||
    pathExistsNoFollow(resolve(repoRoot, event.destination_path))
  ) {
    failRecovery();
  }
}

function appendManifestEvent(repoRoot: string, event: MemoryEpisodeArchiveEvent): void {
  const path = join(repoRoot, MEMORY_EPISODE_MANIFEST_RELATIVE);
  const line = `${JSON.stringify(event)}\n`;
  ensureDir(dirname(path), { recursive: true });
  if (pathExistsNoFollow(path)) appendFileSync(path, line, "utf8");
  else writeFileSync(path, line, { encoding: "utf8", flag: "wx" });
}

/** intent の追記 → 移動 → DB の行の削除 → done の追記、の順に進める。再開時は途中から入る。 */
function executeMove(repoRoot: string, move: PlannedMove, ports: RetireMemoryEpisodesPorts): void {
  const { event, stage } = move;
  const checkpoint = (point: MemoryArchiveCheckpointPoint): void => {
    try {
      ports.checkpoint?.({
        point,
        memoryId: event.memory_id,
        sourcePath: event.source_path,
        destinationPath: event.destination_path,
        sha256: event.sha256,
      });
    } catch (error) {
      throw new MemoryArchiveCheckpointThrown(error);
    }
  };
  if (stage !== "db_delete") assertSourceUnchanged(repoRoot, event);
  if (stage === "new") {
    checkpoint("beforeIntentAppend");
    appendManifestEvent(repoRoot, event);
  }
  if (stage !== "db_delete") {
    checkpoint("afterIntentAppendBeforeRename");
    const destination = resolve(repoRoot, event.destination_path);
    ensureDir(dirname(destination), { recursive: true });
    renameSync(resolve(repoRoot, event.source_path), destination);
  }
  if (move.rowPresent) {
    checkpoint("afterRenameBeforeDbDelete");
    const { deleted } = ports.db.deleteEntryRow({
      memoryId: event.memory_id,
      sourcePath: event.source_path,
    });
    if (deleted !== 1) failRecovery();
  }
  checkpoint("afterDbDeleteBeforeDoneAppend");
  appendManifestEvent(repoRoot, { ...event, state: "done" });
}

function runRetirement(
  input: { repoRoot: string; nowISO: string; dryRun: boolean; includeInferred: boolean },
  ports: RetireMemoryEpisodesPorts,
): RetireMemoryEpisodesResult {
  const repoRoot = canonicalMainRepositoryRoot(input.repoRoot);
  const manifest = loadEpisodeManifest(repoRoot);
  const identity = loadProjectIdentityFromHead({ repoRoot });
  if (!identity.ok) failRecovery();
  const { repositoryIdentity } = identity.value;
  const { total, counts, retirable, tracked } = classifyMemoryDirectory({
    repoRoot,
    repositoryIdentity,
    // 注入が無ければ unknown。merge commit で決まらない対象は移さない側に倒す。
    resolveGitHubStatus: ports.resolveGitHubStatus ?? (() => ({ state: "unknown" })),
  });

  // 全件の検査を終えるまで、ファイル・manifest・DB のどれにも書かない。
  assertSafeArchiveParents(repoRoot, input.nowISO.slice(0, 7));
  const isIncluded = (source: "declared" | "inferred") =>
    input.includeInferred || source === "declared";
  const pendingIds = new Set(manifest.pending.map(({ event }) => event.memory_id));
  // 移動前に止まった inferred は、今回も指定があるときだけ動かす。移動済みのものは索引を揃えて終わらせる。
  const resumed = manifest.pending
    .map((pending) => planPendingMove(pending, tracked, ports.db))
    .filter(
      ({ event, stage }) =>
        stage === "db_delete" || isIncluded(event.selection_basis.lifecycle_source),
    );
  const selected = retirable.filter(
    ({ entry, lifecycleSource }) => !pendingIds.has(entry.memory_id) && isIncluded(lifecycleSource),
  );
  const plan = [
    ...resumed,
    ...selected.map((episode) =>
      planNewMove(episode, { repoRoot, nowISO: input.nowISO, manifest, db: ports.db }),
    ),
  ];
  if (!input.dryRun && plan.length > 0) {
    if (readEpisodeManifestText(repoRoot) !== manifest.text) failRecovery();
    for (const move of plan) executeMove(repoRoot, move, ports);
  }

  return {
    ok: true,
    dryRun: input.dryRun,
    total,
    counts,
    retirable: retirable.map(({ entry, name, lifecycleSource, boundTo }) => ({
      memory_id: entry.memory_id,
      source_path: memorySourcePath(repoRoot, name),
      lifecycle_source: lifecycleSource,
      bound_to: boundTo,
    })),
    moved: plan
      .map(({ event }) => ({
        memory_id: event.memory_id,
        source_path: event.source_path,
        destination_path: event.destination_path,
        sha256: event.sha256,
      }))
      .sort((a, b) => (a.memory_id < b.memory_id ? -1 : 1)),
  };
}

/** 既定は dry-run で、`declared` だけを移す。DB の操作は `ports.db` に限り、省略したら何も読まずに失敗する。 */
export function retireMemoryEpisodes(
  input: { repoRoot: string; nowISO: string; dryRun?: boolean; includeInferred?: boolean },
  ports: RetireMemoryEpisodesPorts,
): RetireMemoryEpisodesResult | RetireMemoryEpisodesFailure {
  if (!isUtcIsoTimestamp(input.nowISO))
    throw new TypeError("nowISO must be a valid UTC ISO-8601 timestamp");
  const db = ports?.db;
  if (!db || typeof db.inspectEntry !== "function" || typeof db.deleteEntryRow !== "function") {
    return { ok: false, reason: "memory_archive_io_failed" };
  }
  try {
    const { repoRoot, nowISO, dryRun = true, includeInferred = false } = input;
    return runRetirement({ repoRoot, nowISO, dryRun, includeInferred }, ports);
  } catch (error) {
    if (error instanceof MemoryArchiveCheckpointThrown) throw error.original;
    if (error instanceof MemoryArchiveFailure) return { ok: false, reason: error.reason };
    return { ok: false, reason: "memory_archive_io_failed" };
  }
}
