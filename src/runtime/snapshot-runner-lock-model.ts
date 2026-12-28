// snapshot runner の同時実行の排他 (issue #1665) の型・定数と、取得の手順が共有する小さな関数。
// 契約: dev/docs/design/harness/L6-function-design/snapshot-runner-lock.md §11。
// 公開の入口は snapshot-runner-lock.ts (ここの型と関数を再 export する)。

import { join } from "node:path";
export interface ProcessIdentity {
  pid: number;
  startToken: string | null;
}
export type ProcessObservation = ProcessIdentity | null | "query_failed";
export type Presence = true | false | "unknown";
export interface SnapshotLockRecord {
  schema: 1;
  lockId: string;
  runner: { pid: number; startToken: string };
  repoRoot: string;
  queuedAt: string;
  generation: number | null;
  acquiredAt: string | null;
}
export type SnapshotLockRead =
  | { kind: "text"; text: string }
  | { kind: "error"; code: string | null };
export type SnapshotLockReadResult =
  | { kind: "ok"; record: SnapshotLockRecord }
  | { kind: "absent" }
  | { kind: "unavailable"; reason: string };
export type ClaimState = "live" | "stale";
export interface SnapshotLockStepInput {
  self: { lockId: string; queuedAt: string };
  current: { generation: number; state: "free" | "live" | "stale" } | null;
  waiters: { lockId: string; queuedAt: string; state: ClaimState }[];
  waitedMs: number;
  maxWaitMs: number;
}
export type SnapshotLockStep =
  | { action: "attempt"; generation: number }
  | { action: "wait" }
  | { action: "give_up" };
export type SnapshotLockMode = "skip_ci" | "nested" | "acquire";
export type SnapshotLockAcquisition =
  | { kind: "acquired"; lockId: string; generation: number; release: () => void }
  | { kind: "nested"; generation: number }
  | { kind: "skipped_ci" }
  | { kind: "busy"; holder: SnapshotLockRecord | null; waitedMs: number; lockDir: string }
  | { kind: "unavailable"; reason: string; lockDir: string };
export interface SnapshotLockModeInput {
  env: { CI?: string; UT_TDD_SNAPSHOT_LOCK_TOKEN?: string };
  current: { record: SnapshotLockRecord; released: boolean } | null;
  currentPresence: Presence | null;
}

export interface SnapshotLockIo {
  mkdir(path: string, recursive?: boolean): void;
  writeFile(path: string, data: string): void;
  rename(from: string, to: string): void;
  link(existing: string, created: string): void;
  readFile(path: string): string;
  readdir(path: string): string[];
  unlink(path: string): void;
}
export interface SnapshotLockDeps {
  io: SnapshotLockIo;
  presence(pid: number): Presence;
  observeIdentity(pid: number): ProcessObservation;
  now(): number;
  sleep(ms: number): void;
  write(line: string): void;
  resolveMode(input: SnapshotLockModeInput): SnapshotLockMode;
  interpretRead(read: SnapshotLockRead): SnapshotLockReadResult;
  classify(
    record: SnapshotLockRecord,
    presence: Presence,
    observed: ProcessObservation | "not_observed",
  ): ClaimState;
  decide(input: SnapshotLockStepInput): SnapshotLockStep;
}
export interface SnapshotLockOptions {
  tmpRoot: string;
  repoRoot: string;
  env: { CI?: string; UT_TDD_SNAPSHOT_LOCK_TOKEN?: string };
  maxWaitMs: number;
  /** 自分の pid。省略時は process.pid。 */
  pid?: number;
}

export const SNAPSHOT_LOCK_DIR_NAME = "ut-tdd-snapshot-runner-lock";
export const SNAPSHOT_LOCK_POLL_MS = 2_000;
export const SNAPSHOT_LOCK_NOTICE_MS = 60_000;
export const SNAPSHOT_LOCK_IDENTITY_PROBE_MS = 300_000;

export function snapshotLockDir(tmpRoot: string): string {
  return join(tmpRoot, SNAPSHOT_LOCK_DIR_NAME);
}

export function identityProbeDue(lastProbeMs: number | null, nowMs: number): boolean {
  return lastProbeMs === null || nowMs - lastProbeMs >= SNAPSHOT_LOCK_IDENTITY_PROBE_MS;
}

export function errorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : null;
}
