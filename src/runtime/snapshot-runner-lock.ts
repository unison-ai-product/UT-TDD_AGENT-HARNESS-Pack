// snapshot runner の同時実行の排他 (issue #1665) の公開の入口。
// 契約: dev/docs/design/harness/L6-function-design/snapshot-runner-lock.md と
// snapshot-runner-lock-protocol.md (以下「手順書」)。
// 判定は純関数が持ち (I9)、ファイル操作と process の観測は deps で注入する。
// 型と定数は snapshot-runner-lock-model.ts、lock dir の読み書きは snapshot-runner-lock-store.ts にある。

import { randomUUID } from "node:crypto";
import {
  type ClaimState,
  type Presence,
  type ProcessObservation,
  SNAPSHOT_LOCK_NOTICE_MS,
  SNAPSHOT_LOCK_POLL_MS,
  type SnapshotLockAcquisition,
  type SnapshotLockDeps,
  type SnapshotLockMode,
  type SnapshotLockModeInput,
  type SnapshotLockOptions,
  type SnapshotLockRead,
  type SnapshotLockReadResult,
  type SnapshotLockRecord,
  type SnapshotLockStep,
  type SnapshotLockStepInput,
} from "./snapshot-runner-lock-model.ts";
import { SnapshotLockStore, type WalkResult } from "./snapshot-runner-lock-store.ts";

export type {
  ClaimState,
  Presence,
  ProcessIdentity,
  ProcessObservation,
  SnapshotLockAcquisition,
  SnapshotLockDeps,
  SnapshotLockIo,
  SnapshotLockMode,
  SnapshotLockModeInput,
  SnapshotLockOptions,
  SnapshotLockRead,
  SnapshotLockReadResult,
  SnapshotLockRecord,
  SnapshotLockStep,
  SnapshotLockStepInput,
} from "./snapshot-runner-lock-model.ts";
export {
  identityProbeDue,
  SNAPSHOT_LOCK_DIR_NAME,
  SNAPSHOT_LOCK_IDENTITY_PROBE_MS,
  SNAPSHOT_LOCK_NOTICE_MS,
  SNAPSHOT_LOCK_POLL_MS,
  snapshotLockDir,
} from "./snapshot-runner-lock-model.ts";

// ---- 純関数 (I9) ----

type QueueEntry = { lockId: string; queuedAt: string };

/** 到着順 (queuedAt、同じなら lockId の辞書順)。本体 §6。 */
function arrivalOrder(a: QueueEntry, b: QueueEntry): number {
  const at = Date.parse(a.queuedAt);
  const bt = Date.parse(b.queuedAt);
  if (at !== bt) return at < bt ? -1 : 1;
  if (a.lockId === b.lockId) return 0;
  return a.lockId < b.lockId ? -1 : 1;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function resolveSnapshotLockMode(input: SnapshotLockModeInput): SnapshotLockMode {
  if (input.env.CI === "true") return "skip_ci";
  const token = input.env.UT_TDD_SNAPSHOT_LOCK_TOKEN;
  const current = input.current;
  if (
    token &&
    current !== null &&
    current.record.lockId === token &&
    !current.released &&
    input.currentPresence !== false
  )
    return "nested";
  return "acquire";
}

export function parseSnapshotLockWaitMs(
  raw: string | undefined,
): { ok: true; ms: number } | { ok: false; message: string } {
  if (raw === undefined || raw === "") return { ok: true, ms: 0 };
  if (/^[0-9]+$/.test(raw)) {
    const ms = Number(raw);
    if (Number.isSafeInteger(ms)) return { ok: true, ms };
  }
  return {
    ok: false,
    message: `UT_TDD_SNAPSHOT_LOCK_WAIT_MS must be a non-negative decimal integer in milliseconds (got ${JSON.stringify(raw)})`,
  };
}

export function presenceFromKill(errorCode: string | null): Presence {
  if (errorCode === null || errorCode === "EPERM") return true;
  if (errorCode === "ESRCH") return false;
  return "unknown";
}

export function interpretSnapshotLockRead(read: SnapshotLockRead): SnapshotLockReadResult {
  if (read.kind === "error") {
    if (read.code === "ENOENT") return { kind: "absent" };
    return { kind: "unavailable", reason: read.code ?? "UNKNOWN" };
  }
  let value: unknown;
  try {
    value = JSON.parse(read.text);
  } catch {
    return { kind: "unavailable", reason: "malformed" };
  }
  if (!isValidRecord(value)) return { kind: "unavailable", reason: "malformed" };
  return { kind: "ok", record: value };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** record の最小の形 (schema 1・lockId・runner.pid 正の整数・runner.startToken)。 */
function isValidRecord(value: unknown): value is SnapshotLockRecord {
  if (!isObject(value) || value.schema !== 1 || !isNonEmptyString(value.lockId)) return false;
  const runner = value.runner;
  if (!isObject(runner)) return false;
  const pid = runner.pid;
  return (
    typeof pid === "number" &&
    Number.isInteger(pid) &&
    pid > 0 &&
    isNonEmptyString(runner.startToken)
  );
}

export function classifySnapshotLockClaim(
  record: SnapshotLockRecord,
  presence: Presence,
  observed: ProcessObservation | "not_observed",
): ClaimState {
  if (presence === false) return "stale"; // K1
  if (observed === null) return "stale"; // K2
  if (
    typeof observed === "object" &&
    typeof observed.startToken === "string" &&
    observed.startToken !== record.runner.startToken
  )
    return "stale"; // K3
  return "live"; // K4
}

export function decideSnapshotLockStep(input: SnapshotLockStepInput): SnapshotLockStep {
  const head = [input.self, ...input.waiters.filter((waiter) => waiter.state === "live")].sort(
    arrivalOrder,
  )[0];
  const attemptable = input.current === null || input.current.state !== "live";
  if (attemptable && head?.lockId === input.self.lockId)
    return {
      action: "attempt",
      generation: input.current === null ? 1 : input.current.generation + 1,
    };
  if (input.waitedMs >= input.maxWaitMs) return { action: "give_up" };
  return { action: "wait" };
}

export function snapshotStageEnv(
  env: NodeJS.ProcessEnv,
  acquisition: SnapshotLockAcquisition,
): NodeJS.ProcessEnv {
  if (acquisition.kind !== "acquired") return { ...env };
  return { ...env, UT_TDD_SNAPSHOT_LOCK_TOKEN: acquisition.lockId };
}

// ---- 取得と解放の手順 (手順書 §2) ----

const holderOf = (walked: WalkResult): SnapshotLockRecord | null =>
  walked.kind === "ok" && walked.generation > 0 && !walked.released ? walked.record : null;

/** 現在の世代を読んだ後の mode の判定 (本体 §8)。lock dir に書かず、identity の port を呼ばない (I5)。 */
function resolveAfterRead(
  current: Extract<WalkResult, { kind: "ok" }>,
  options: SnapshotLockOptions,
  deps: SnapshotLockDeps,
): SnapshotLockAcquisition | null {
  const holder = holderOf(current);
  const mode = deps.resolveMode({
    env: options.env,
    current: holder === null ? null : { record: holder, released: false },
    currentPresence: holder === null ? null : deps.presence(holder.runner.pid),
  });
  if (mode === "skip_ci") {
    deps.write("snapshot-lock: skipped reason=ci");
    return { kind: "skipped_ci" };
  }
  if (mode !== "nested") return null;
  deps.write(
    `snapshot-lock: nested generation=${current.generation} holder_pid=${holder?.runner.pid ?? ""}`,
  );
  return { kind: "nested", generation: current.generation };
}

/** 待っている worker に見せる holder の素性 (表示のみ、判定に使わない)。held_ms は acquiredAt からの経過。 */
function holderInfo(holder: SnapshotLockRecord | null, nowMs: number): string {
  const acquired = holder?.acquiredAt ? Date.parse(holder.acquiredAt) : Number.NaN;
  const heldMs = Number.isNaN(acquired) ? "" : Math.max(0, nowMs - acquired);
  return `holder_pid=${holder?.runner.pid ?? ""} holder_repo=${holder?.repoRoot ?? ""} held_ms=${heldMs}`;
}

function positionOf(self: QueueEntry, waiters: readonly QueueEntry[]): string {
  const queue = [self, ...waiters].sort(arrivalOrder);
  return `${queue.findIndex((entry) => entry.lockId === self.lockId) + 1}/${queue.length}`;
}

function createSelfClaim(
  options: SnapshotLockOptions,
  deps: SnapshotLockDeps,
  identity: { pid: number; startToken: string },
) {
  const selfPid = options.pid ?? process.pid;
  const startToken = identity.startToken;
  const startedMs = deps.now();
  const self: QueueEntry = { lockId: randomUUID(), queuedAt: new Date(startedMs).toISOString() };
  const recordOf = <G extends number | null>(generation: G) => ({
    schema: 1 as const,
    lockId: self.lockId,
    runner: { pid: selfPid, startToken },
    repoRoot: options.repoRoot,
    queuedAt: self.queuedAt,
    generation,
    acquiredAt: generation === null ? null : new Date(deps.now()).toISOString(),
  });
  return { self, startedMs, recordOf };
}

type SelfClaim = ReturnType<typeof createSelfClaim>;

/** 手順 1: 観測失敗と process 不在は固定 reason で区別し、どちらも何も書かない (I4)。 */
function selfClaim(
  options: SnapshotLockOptions,
  deps: SnapshotLockDeps,
): { claim: SelfClaim } | { reason: "query_failed" | "identity_unavailable" } {
  const selfPid = options.pid ?? process.pid;
  const identity = deps.observeIdentity(selfPid);
  if (identity === "query_failed") return { reason: "query_failed" };
  if (identity === null || !isNonEmptyString(identity.startToken))
    return { reason: "identity_unavailable" };
  return {
    claim: createSelfClaim(options, deps, { pid: selfPid, startToken: identity.startToken }),
  };
}

/** 手順 2〜5 (待ち・順番・link・解放の handle)。1 回の取得の状態を持つ。 */
class AcquireSession {
  private readonly store: SnapshotLockStore;
  private readonly deps: SnapshotLockDeps;
  private readonly maxWaitMs: number;
  private readonly claim: SelfClaim;
  private queuePath: string | null = null;
  private announced = false;
  private nextNotice = SNAPSHOT_LOCK_NOTICE_MS;

  constructor(
    store: SnapshotLockStore,
    deps: SnapshotLockDeps,
    input: { maxWaitMs: number; claim: SelfClaim },
  ) {
    this.store = store;
    this.deps = deps;
    this.maxWaitMs = input.maxWaitMs;
    this.claim = input.claim;
  }

  unavailable(reason: string): SnapshotLockAcquisition {
    return { kind: "unavailable", reason, lockDir: this.store.lockDir };
  }

  private dropQueue(): void {
    const path = this.queuePath;
    this.queuePath = null;
    if (path !== null) this.store.ignore(() => this.deps.io.unlink(path));
  }

  private finish(result: SnapshotLockAcquisition): SnapshotLockAcquisition {
    this.dropQueue();
    return result;
  }

  /** 手順 2: 待つ場合は queue entry を公開する。失敗は unavailable。 */
  publish(): SnapshotLockAcquisition | null {
    if (this.maxWaitMs <= 0) return null;
    const published = this.store.publishQueue(this.claim.recordOf(null));
    if (!published.ok) return this.unavailable(published.reason);
    this.queuePath = published.value;
    return null;
  }

  /** 手順 3 の繰り返し。最初の walk の結果を受け取る。 */
  run(first: WalkResult): SnapshotLockAcquisition {
    let current = first;
    for (;;) {
      if (current.kind === "unavailable") return this.finish(this.unavailable(current.reason));
      const holder = holderOf(current);
      const waiters = this.store.waiters(this.claim.self.lockId);
      if (!waiters.ok) return this.finish(this.unavailable(waiters.reason));
      const state = this.stateOf(current, holder);
      const waitedMs = this.deps.now() - this.claim.startedMs;
      const step = this.deps.decide({
        self: this.claim.self,
        current: state,
        waiters: waiters.value,
        waitedMs,
        maxWaitMs: this.maxWaitMs,
      });
      if (step.action === "give_up")
        return this.finish({ kind: "busy", holder, waitedMs, lockDir: this.store.lockDir });
      if (step.action === "attempt") {
        const result = this.attempt(step.generation);
        if (result !== null) return result;
      } else this.wait(holder, waiters.value);
      current = this.store.walk();
    }
  }

  private stateOf(
    current: Extract<WalkResult, { kind: "ok" }>,
    holder: SnapshotLockRecord | null,
  ): SnapshotLockStepInput["current"] {
    if (current.generation === 0) return null;
    return {
      generation: current.generation,
      state: holder === null ? "free" : this.store.classify(holder),
    };
  }

  /** 手順 4・5。null は EEXIST (他者が先に作った番号から walk を続ける、I3)。 */
  private attempt(generation: number): SnapshotLockAcquisition | null {
    const attempted = this.store.attempt(this.claim.recordOf(generation));
    if (attempted.kind === "unavailable") return this.finish(this.unavailable(attempted.reason));
    if (attempted.kind === "taken") {
      this.store.markTaken(generation);
      return null;
    }
    if (attempted.kind === "retry") return null;
    this.dropQueue();
    const { lockId } = this.claim.self;
    this.store.writeHint(lockId, generation);
    this.deps.write(
      `snapshot-lock: acquired generation=${generation} waited_ms=${this.deps.now() - this.claim.startedMs} lock=${this.store.lockDir}`,
    );
    return {
      kind: "acquired",
      lockId,
      generation,
      release: () => this.store.release({ lockId, generation }),
    };
  }

  /** 待ち始めの 1 行、60,000 ms ごとの 1 行 (I10)。 */
  private wait(holder: SnapshotLockRecord | null, waiters: readonly QueueEntry[]): void {
    const { self, startedMs } = this.claim;
    if (!this.announced) {
      this.announced = true;
      this.deps.write(
        `snapshot-lock: waiting position=${positionOf(self, waiters)} ${holderInfo(holder, this.deps.now())} lock=${this.store.lockDir}`,
      );
    }
    this.deps.sleep(SNAPSHOT_LOCK_POLL_MS);
    const waited = this.deps.now() - startedMs;
    if (waited < this.nextNotice) return;
    this.deps.write(
      `snapshot-lock: still-waiting waited_ms=${waited} position=${positionOf(self, waiters)} ${holderInfo(holder, this.deps.now())}`,
    );
    while (this.nextNotice <= waited) this.nextNotice += SNAPSHOT_LOCK_NOTICE_MS;
  }
}

export function acquireSnapshotLock(
  options: SnapshotLockOptions,
  deps: SnapshotLockDeps,
): SnapshotLockAcquisition {
  const store = new SnapshotLockStore(options.tmpRoot, deps);
  const unavailable = (reason: string): SnapshotLockAcquisition => ({
    kind: "unavailable",
    reason,
    lockDir: store.lockDir,
  });
  if (deps.resolveMode({ env: options.env, current: null, currentPresence: null }) === "skip_ci") {
    deps.write("snapshot-lock: skipped reason=ci");
    return { kind: "skipped_ci" };
  }
  const current = store.walk();
  if (current.kind === "unavailable") return unavailable(current.reason);
  const early = resolveAfterRead(current, options, deps);
  if (early !== null) return early;
  const identity = selfClaim(options, deps);
  if ("reason" in identity) return unavailable(identity.reason);
  const prepared = store.prepare();
  if (!prepared.ok) return unavailable(prepared.reason);
  const session = new AcquireSession(store, deps, {
    maxWaitMs: options.maxWaitMs,
    claim: identity.claim,
  });
  return session.publish() ?? session.run(current);
}
