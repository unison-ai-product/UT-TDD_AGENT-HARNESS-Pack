/**
 * エピソード退避の manifest (`ut-tdd.memory-episode-archive/v1`) の検証と、退避済み・中断中の状態の照合
 * (memory.md §4.2、issue #963)。ここは読むだけで、ファイルにも DB にも書かない。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathExistsNoFollow, readRegularFileSync } from "../shared/fs.ts";
import { memoryFileNameFor, memoryStorageRoot, parseMemoryFile } from "./index.ts";

export type MemoryArchiveFailureReason =
  | "memory_archive_recovery_conflict"
  | "memory_archive_io_failed";

export interface MemoryEpisodeArchiveEvent {
  schema: "ut-tdd.memory-episode-archive/v1";
  state: "intent" | "done";
  memory_id: string;
  source_path: string;
  destination_path: string;
  sha256: string;
  bytes: number;
  bound_to: string[];
  selection_basis: {
    kind: "memory-episode-closure/v1";
    lifecycle_source: "declared" | "inferred";
    closed_evidence: Array<
      | { url: string; via: "git_first_parent_merge"; commit_sha: string }
      | { url: string; via: "github_closed"; observed_state: "closed" }
    >;
  };
  recorded_at: string;
}

export const MEMORY_EPISODE_MANIFEST_SCHEMA = "ut-tdd.memory-episode-archive/v1" as const;
export const MEMORY_EPISODE_MANIFEST_RELATIVE = join(
  ".ut-tdd",
  "archive",
  "memory-episodes",
  "manifest.jsonl",
);

export class MemoryArchiveFailure extends Error {
  readonly reason: MemoryArchiveFailureReason;

  constructor(reason: MemoryArchiveFailureReason) {
    super(reason);
    this.reason = reason;
  }
}

export function isUtcIsoTimestamp(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/.exec(value);
  if (!match) return false;
  const [, year, month, day, hour, minute, second, fraction = ""] = match;
  const milliseconds = Number(fraction.padEnd(3, "0"));
  const date = new Date(value);
  return (
    Number.isFinite(date.getTime()) &&
    date.toISOString() ===
      `${year}-${month}-${day}T${hour}:${minute}:${second}.${String(milliseconds).padStart(3, "0")}Z`
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).sort().join("\0") === [...keys].sort().join("\0");
}

function sameJsonValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => sameJsonValue(value, right[index]))
    );
  }
  if (!isRecord(left) || !isRecord(right)) return false;
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key, index) => key === rightKeys[index] && sameJsonValue(left[key], right[key]))
  );
}

function sameMemoryEpisodePayload(
  intent: MemoryEpisodeArchiveEvent,
  done: MemoryEpisodeArchiveEvent,
): boolean {
  const { state: intentState, ...intentPayload } = intent;
  const { state: doneState, ...donePayload } = done;
  return (
    intentState === "intent" && doneState === "done" && sameJsonValue(intentPayload, donePayload)
  );
}

function isMemoryEpisodeArchiveEvent(value: unknown): value is MemoryEpisodeArchiveEvent {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      "schema",
      "state",
      "memory_id",
      "source_path",
      "destination_path",
      "sha256",
      "bytes",
      "bound_to",
      "selection_basis",
      "recorded_at",
    ]) ||
    value.schema !== MEMORY_EPISODE_MANIFEST_SCHEMA ||
    (value.state !== "intent" && value.state !== "done") ||
    typeof value.memory_id !== "string" ||
    value.memory_id.length === 0 ||
    typeof value.source_path !== "string" ||
    typeof value.destination_path !== "string" ||
    typeof value.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(value.sha256) ||
    !Number.isSafeInteger(value.bytes) ||
    (value.bytes as number) < 0 ||
    !Array.isArray(value.bound_to) ||
    !value.bound_to.every((url) => typeof url === "string") ||
    !isUtcIsoTimestamp(String(value.recorded_at))
  ) {
    return false;
  }
  const basis = value.selection_basis;
  if (
    !isRecord(basis) ||
    !hasExactKeys(basis, ["kind", "lifecycle_source", "closed_evidence"]) ||
    basis.kind !== "memory-episode-closure/v1" ||
    (basis.lifecycle_source !== "declared" && basis.lifecycle_source !== "inferred") ||
    !Array.isArray(basis.closed_evidence)
  ) {
    return false;
  }
  const evidenceUrls: string[] = [];
  for (const evidence of basis.closed_evidence) {
    if (!isRecord(evidence) || typeof evidence.url !== "string") return false;
    if (
      hasExactKeys(evidence, ["url", "via", "commit_sha"]) &&
      evidence.via === "git_first_parent_merge" &&
      typeof evidence.commit_sha === "string" &&
      /^[0-9a-f]{40}$/.test(evidence.commit_sha)
    ) {
      evidenceUrls.push(evidence.url);
      continue;
    }
    if (
      hasExactKeys(evidence, ["url", "via", "observed_state"]) &&
      evidence.via === "github_closed" &&
      evidence.observed_state === "closed"
    ) {
      evidenceUrls.push(evidence.url);
      continue;
    }
    return false;
  }
  const boundTo = value.bound_to as string[];
  return (
    boundTo.length > 0 &&
    JSON.stringify(boundTo) === JSON.stringify([...boundTo].sort()) &&
    JSON.stringify(evidenceUrls) === JSON.stringify(boundTo)
  );
}

function isStateChannelArchiveEvent(value: unknown): boolean {
  if (!isRecord(value) || value.schema !== "ut-tdd.state-channel-memory-archive/v1") return false;
  if (
    !hasExactKeys(value, [
      "schema",
      "state",
      "memory_id",
      "source_path",
      "destination_path",
      "sha256",
      "bytes",
      "bound_to",
      "selection_basis",
      "recorded_at",
    ]) ||
    (value.state !== "intent" && value.state !== "done") ||
    typeof value.memory_id !== "string" ||
    value.memory_id.length === 0 ||
    typeof value.source_path !== "string" ||
    typeof value.destination_path !== "string" ||
    typeof value.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(value.sha256) ||
    !Number.isSafeInteger(value.bytes) ||
    (value.bytes as number) < 0 ||
    !Array.isArray(value.bound_to) ||
    value.bound_to.length !== 0 ||
    !isUtcIsoTimestamp(String(value.recorded_at))
  ) {
    return false;
  }
  const basis = value.selection_basis;
  return (
    isRecord(basis) &&
    hasExactKeys(basis, ["kind", "snapshot_sha256", "memory_id", "content_sha256"]) &&
    basis.kind === "state-channel-target-snapshot/v1" &&
    typeof basis.snapshot_sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(basis.snapshot_sha256) &&
    basis.memory_id === value.memory_id &&
    basis.content_sha256 === value.sha256
  );
}

export function canonicalMainRepositoryRoot(repoRoot: string): string {
  const root = realpathSync(repoRoot);
  const gitDirectory = lstatSync(join(root, ".git"));
  if (!gitDirectory.isDirectory() || gitDirectory.isSymbolicLink()) {
    throw new MemoryArchiveFailure("memory_archive_recovery_conflict");
  }
  const gitRoot = execFileSync("git", ["-C", root, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  const commonDir = execFileSync(
    "git",
    ["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    },
  ).trim();
  if (
    realpathSync(gitRoot) !== root ||
    realpathSync(commonDir) !== realpathSync(join(root, ".git"))
  ) {
    throw new MemoryArchiveFailure("memory_archive_recovery_conflict");
  }
  return root;
}

export function isContainedWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel !== "" && rel !== "." && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel)
  );
}

export function assertSafeArchiveParents(repoRoot: string, month: string): void {
  const parts = [".ut-tdd", "archive", "memory-episodes", month];
  let current = repoRoot;
  for (const part of parts) {
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        !isContainedWithin(repoRoot, realpathSync(current))
      ) {
        throw new MemoryArchiveFailure("memory_archive_recovery_conflict");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw error;
    }
  }
}

export function failRecovery(): never {
  throw new MemoryArchiveFailure("memory_archive_recovery_conflict");
}

/** `.ut-tdd/memory` 直下のファイルの repo 相対 path (`/` 区切り)。 */
export function memorySourcePath(repoRoot: string, name: string): string {
  return relative(repoRoot, join(memoryStorageRoot(repoRoot), name)).replaceAll("\\", "/");
}

/** 移し先の repo 相対 path (`/` 区切り)。 */
export function episodeDestinationPath(month: string, name: string): string {
  return [".ut-tdd", "archive", "memory-episodes", month, name].join("/");
}

/** `intent` はあるが `done` が無い退避。`rename` は移動前、`db_delete` は移動後に止まったもの。 */
export interface PendingEpisode {
  event: MemoryEpisodeArchiveEvent;
  contentHash: string;
  stage: "rename" | "db_delete";
}

export interface EpisodeManifestState {
  text: string | null;
  archivedIds: Set<string>;
  pending: PendingEpisode[];
}

/** manifest が無ければ null。symlink や通常ファイル以外は conflict。 */
export function readEpisodeManifestText(repoRoot: string): string | null {
  const path = join(repoRoot, MEMORY_EPISODE_MANIFEST_RELATIVE);
  if (!pathExistsNoFollow(path)) return null;
  const file = readRegularFileSync(path, { rejectSymlink: true });
  if (file.kind !== "file") failRecovery();
  return file.bytes.toString("utf8");
}

/** 全行を閉じた schema で検証する。#1062 の有効な行は読み飛ばし、未知・不正な行は conflict。 */
function parseManifestEvents(text: string): MemoryEpisodeArchiveEvent[] {
  if (text === "") return [];
  if (!text.endsWith("\n")) failRecovery();
  const events: MemoryEpisodeArchiveEvent[] = [];
  for (const line of text.slice(0, -1).split("\n")) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      failRecovery();
    }
    if (isStateChannelArchiveEvent(value)) continue;
    if (!isMemoryEpisodeArchiveEvent(value)) failRecovery();
    events.push(value);
  }
  return events;
}

/** event の path と、いまファイルがある側の内容を照合し、どこまで進んだかを返す。 */
function inspectEventFile(
  repoRoot: string,
  event: MemoryEpisodeArchiveEvent,
): { stage: "rename" | "db_delete"; contentHash: string } {
  const name = basename(event.source_path);
  const month = event.recorded_at.slice(0, 7);
  if (
    name === "" ||
    event.source_path !== memorySourcePath(repoRoot, name) ||
    event.destination_path !== episodeDestinationPath(month, name)
  ) {
    failRecovery();
  }
  assertSafeArchiveParents(repoRoot, month);
  const source = resolve(repoRoot, event.source_path);
  const destination = resolve(repoRoot, event.destination_path);
  const sourceExists = pathExistsNoFollow(source);
  if (sourceExists === pathExistsNoFollow(destination)) failRecovery();
  const file = readRegularFileSync(sourceExists ? source : destination, { rejectSymlink: true });
  if (
    file.kind !== "file" ||
    file.bytes.byteLength !== event.bytes ||
    createHash("sha256").update(file.bytes).digest("hex") !== event.sha256
  ) {
    failRecovery();
  }
  const entry = parseArchivedEntry(repoRoot, event.source_path, file.bytes.toString("utf8"));
  if (
    entry.memory_id !== event.memory_id ||
    memoryFileNameFor(entry.kind, entry.memory_id) !== name
  ) {
    failRecovery();
  }
  return { stage: sourceExists ? "rename" : "db_delete", contentHash: entry.content_hash };
}

function parseArchivedEntry(repoRoot: string, sourcePath: string, text: string) {
  try {
    return parseMemoryFile(repoRoot, sourcePath, text);
  } catch {
    return failRecovery();
  }
}

/** manifest の全行と、行が指すファイルを照合する。`done` は同じ `memory_id` の未完の `intent` と対応づける。 */
export function loadEpisodeManifest(repoRoot: string): EpisodeManifestState {
  const text = readEpisodeManifestText(repoRoot);
  const archivedIds = new Set<string>();
  const open = new Map<string, MemoryEpisodeArchiveEvent>();
  for (const event of parseManifestEvents(text ?? "")) {
    const id = event.memory_id;
    const intent = open.get(id);
    if (event.state === "intent") {
      if (intent || archivedIds.has(id)) failRecovery();
      open.set(id, event);
      continue;
    }
    if (!intent || !sameMemoryEpisodePayload(intent, event)) failRecovery();
    if (inspectEventFile(repoRoot, event).stage !== "db_delete") failRecovery();
    open.delete(id);
    archivedIds.add(id);
  }
  const pending = [...open.values()].map((event) => ({
    event,
    ...inspectEventFile(repoRoot, event),
  }));
  return { text, archivedIds, pending };
}
