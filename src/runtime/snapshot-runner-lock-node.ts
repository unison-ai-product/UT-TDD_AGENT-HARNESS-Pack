// snapshot runner の排他 (issue #1665) の実物の port (node:fs・process・identity の観測) と、
// runner が出す busy の行。契約: dev/docs/design/harness/L6-function-design/snapshot-runner-lock.md §9・§10。
// 判定は snapshot-runner-lock.ts の純関数が持ち、ここは実物をつなぐだけにする。

import {
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { observeProcessIdentity } from "./process-identity.ts";
import {
  classifySnapshotLockClaim,
  decideSnapshotLockStep,
  interpretSnapshotLockRead,
  presenceFromKill,
  resolveSnapshotLockMode,
  type SnapshotLockAcquisition,
  type SnapshotLockDeps,
  type SnapshotLockOptions,
} from "./snapshot-runner-lock.ts";

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function defaultSnapshotLockDeps(
  write: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): SnapshotLockDeps {
  return {
    io: {
      mkdir: (path, recursive = true) => void mkdirSync(path, { recursive }),
      writeFile: (path, data) => writeFileSync(path, data),
      rename: (from, to) => renameSync(from, to),
      link: (existing, created) => linkSync(existing, created),
      readFile: (path) => readFileSync(path, "utf8"),
      readdir: (path) => readdirSync(path),
      unlink: (path) => unlinkSync(path),
    },
    presence: (pid) => {
      try {
        process.kill(pid, 0);
        return presenceFromKill(null);
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        return presenceFromKill(typeof code === "string" ? code : null);
      }
    },
    observeIdentity: (pid) => observeProcessIdentity(pid),
    now: () => Date.now(),
    sleep: sleepSync,
    write,
    resolveMode: resolveSnapshotLockMode,
    interpretRead: interpretSnapshotLockRead,
    classify: classifySnapshotLockClaim,
    decide: decideSnapshotLockStep,
  };
}

/** runner の入口 (dev/scripts/run-vitest-snapshot.ts の runSnapshotRunnerMain) が使う port。 */
export interface SnapshotRunnerMainDeps {
  acquire(options: SnapshotLockOptions): SnapshotLockAcquisition;
  release(acquisition: SnapshotLockAcquisition): void;
  run(args: readonly string[], repoRoot: string, stageEnv: NodeJS.ProcessEnv): void;
  parseWaitMs(raw: string | undefined): { ok: true; ms: number } | { ok: false; message: string };
  stageEnv(env: NodeJS.ProcessEnv, acquisition: SnapshotLockAcquisition): NodeJS.ProcessEnv;
  getuid?: () => number;
  write(line: string): void;
  repoRoot?: string;
  tmpRoot?: string;
}

/** 取得した lock だけを解放する (nested・skipped_ci は何もしない、本体 §8)。 */
export function releaseSnapshotLock(acquisition: SnapshotLockAcquisition): void {
  if (acquisition.kind === "acquired") acquisition.release();
}

/** busy (exit 2) の 2 行 (本体 §9)。holder が読めなければ値は空。 */
export function snapshotBusyLines(
  busy: Extract<SnapshotLockAcquisition, { kind: "busy" }>,
): [string, string] {
  const holder = busy.holder;
  return [
    `snapshot-lock: busy holder_pid=${holder?.runner.pid ?? ""} holder_repo=${holder?.repoRoot ?? ""} since=${holder?.acquiredAt ?? ""} generation=${holder?.generation ?? ""} waited_ms=${busy.waitedMs} lock=${busy.lockDir}`,
    "snapshot-lock: hint set UT_TDD_SNAPSHOT_LOCK_WAIT_MS=<ms> to wait in arrival order; a dead holder is replaced by the next start",
  ];
}
