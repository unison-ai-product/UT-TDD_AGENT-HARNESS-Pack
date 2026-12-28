// snapshot runner の lock dir の読み書き (issue #1665)。
// 契約: dev/docs/design/harness/L6-function-design/snapshot-runner-lock-protocol.md §2・§3。
// 世代ファイル (gen-<g>.json) と released-<g> は作った後に消さず、rename も書き換えもしない (I2)。
// 判定 (分類・順番) は deps の純関数に任せ、ここはファイルの操作と失敗の扱い (手順書 §3.3) だけを持つ。

import { join } from "node:path";
import {
  type ClaimState,
  errorCode,
  identityProbeDue,
  type ProcessObservation,
  type SnapshotLockDeps,
  type SnapshotLockReadResult,
  type SnapshotLockRecord,
  type SnapshotLockStepInput,
  snapshotLockDir,
} from "./snapshot-runner-lock-model.ts";

export type WalkResult =
  | {
      kind: "ok";
      /** 0 は世代なし。 */
      generation: number;
      record: SnapshotLockRecord | null;
      released: boolean;
    }
  | { kind: "unavailable"; reason: string };

export type Outcome<T> = { ok: true; value: T } | { ok: false; reason: string };

export type AttemptResult =
  | { kind: "acquired" }
  | { kind: "taken" }
  | { kind: "retry" }
  | { kind: "unavailable"; reason: string };

const fail = (error: unknown): { ok: false; reason: string } => ({
  ok: false,
  reason: errorCode(error) ?? "UNKNOWN",
});

export class SnapshotLockStore {
  readonly lockDir: string;
  /** 同じ取得の中で在ると確かめた最大の番号 (手順書 §2.1 の既知の番号)。 */
  private known = 0;
  private readonly lastProbe = new Map<string, number>();

  private readonly deps: SnapshotLockDeps;

  constructor(tmpRoot: string, deps: SnapshotLockDeps) {
    this.deps = deps;
    this.lockDir = snapshotLockDir(tmpRoot);
  }

  at(name: string): string {
    return join(this.lockDir, name);
  }

  read(path: string): SnapshotLockReadResult {
    let text: string;
    try {
      text = this.deps.io.readFile(path);
    } catch (error) {
      return this.deps.interpretRead({ kind: "error", code: errorCode(error) });
    }
    return this.deps.interpretRead({ kind: "text", text });
  }

  ignore(action: () => void): void {
    try {
      action();
    } catch {
      // 判定に使わない片付け (手順書 §3.3)。
    }
  }

  /** hint は助言。読めない・壊れている・指す世代が無いときは gen-1 から (手順書 §2.4)。 */
  private hintStart(): Outcome<number> {
    let hint: number;
    try {
      const text = this.deps.io.readFile(this.at("hint")).trim();
      if (!/^[0-9]+$/.test(text)) return { ok: true, value: 1 };
      hint = Number(text);
    } catch {
      return { ok: true, value: 1 };
    }
    if (!Number.isSafeInteger(hint) || hint < 1) return { ok: true, value: 1 };
    const probe = this.read(this.at(`gen-${hint}.json`));
    if (probe.kind === "ok") return { ok: true, value: hint };
    if (probe.kind === "absent") return { ok: true, value: 1 };
    return { ok: false, reason: probe.reason };
  }

  /** 現在の世代を決まった名前で前へたどって求める (手順書 §2.1、§3.1)。 */
  walk(): WalkResult {
    let start = this.known;
    if (start === 0) {
      const fromHint = this.hintStart();
      if (!fromHint.ok) return { kind: "unavailable", reason: fromHint.reason };
      start = fromHint.value;
    }
    let record: SnapshotLockRecord | null = null;
    let generation = 0;
    for (let n = start; ; n += 1) {
      const result = this.read(this.at(`gen-${n}.json`));
      if (result.kind === "unavailable") return result;
      if (result.kind === "absent") {
        if (n <= this.known) return { kind: "unavailable", reason: "generation_missing" };
        break;
      }
      record = result.record;
      generation = n;
      if (n > this.known) this.known = n;
    }
    if (generation === 0) return { kind: "ok", generation: 0, record: null, released: false };
    try {
      this.deps.io.readFile(this.at(`released-${generation}`));
      return { kind: "ok", generation, record, released: true };
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT") return { kind: "ok", generation, record, released: false };
      return { kind: "unavailable", reason: code ?? "UNKNOWN" };
    }
  }

  /** link の EEXIST で他者が作ったと分かった番号を既知に加える (I3)。 */
  markTaken(generation: number): void {
    if (generation > this.known) this.known = generation;
  }

  classify(record: SnapshotLockRecord): ClaimState {
    const presence = this.deps.presence(record.runner.pid);
    const nowMs = this.deps.now();
    let observed: ProcessObservation | "not_observed" = "not_observed";
    if (presence !== false && identityProbeDue(this.lastProbe.get(record.lockId) ?? null, nowMs)) {
      observed = this.deps.observeIdentity(record.runner.pid);
      this.lastProbe.set(record.lockId, nowMs);
    }
    return this.deps.classify(record, presence, observed);
  }

  prepare(): Outcome<null> {
    try {
      this.deps.io.mkdir(this.lockDir);
      this.deps.io.mkdir(this.at("queue"));
      this.deps.io.mkdir(this.at("tmp"));
      return { ok: true, value: null };
    } catch (error) {
      return fail(error);
    }
  }

  /** tmp に書き切ってから自分だけの名前へ rename で公開する (本体 §4)。 */
  publishQueue(record: SnapshotLockRecord): Outcome<string> {
    const tmp = this.at(join("tmp", `${record.lockId}.json`));
    const target = this.at(join("queue", `${record.lockId}.json`));
    try {
      this.deps.io.writeFile(tmp, JSON.stringify(record));
      this.deps.io.rename(tmp, target);
      return { ok: true, value: target };
    } catch (error) {
      this.ignore(() => this.deps.io.unlink(tmp));
      return fail(error);
    }
  }

  /** 待っている者を読み、stale は消し、live だけを返す (本体 §6、手順書 §3.1)。 */
  waiters(selfLockId: string): Outcome<SnapshotLockStepInput["waiters"]> {
    let names: string[];
    try {
      names = this.deps.io.readdir(this.at("queue"));
    } catch (error) {
      return fail(error);
    }
    const live: SnapshotLockStepInput["waiters"] = [];
    for (const name of names) {
      if (!name.endsWith(".json") || name === `${selfLockId}.json`) continue;
      const path = this.at(join("queue", name));
      const result = this.read(path);
      if (result.kind === "absent") continue;
      if (result.kind === "unavailable") return { ok: false, reason: result.reason };
      if (this.classify(result.record) === "stale") {
        this.ignore(() => this.deps.io.unlink(path));
        continue;
      }
      live.push({ lockId: result.record.lockId, queuedAt: result.record.queuedAt, state: "live" });
    }
    return { ok: true, value: live };
  }

  /** 世代ファイルは tmp に書き切ってから link で作る。EEXIST は他者の取得 (手順書 §2.2 手順 4)。 */
  attempt(record: SnapshotLockRecord & { generation: number }): AttemptResult {
    const tmp = this.at(join("tmp", `${record.lockId}.json`));
    try {
      this.deps.io.writeFile(tmp, JSON.stringify(record));
    } catch (error) {
      const repair = errorCode(error) === "ENOENT" ? this.repairWaitingTmp(record) : "no";
      if (repair === "retry") return { kind: "retry" };
      if (repair === "repaired") {
        try {
          this.deps.io.writeFile(tmp, JSON.stringify(record));
        } catch (retryError) {
          this.ignore(() => this.deps.io.unlink(tmp));
          return { kind: "unavailable", reason: errorCode(retryError) ?? "UNKNOWN" };
        }
      } else {
        this.ignore(() => this.deps.io.unlink(tmp));
        return { kind: "unavailable", reason: errorCode(error) ?? "UNKNOWN" };
      }
    }
    let linkError: unknown = null;
    try {
      this.deps.io.link(tmp, this.at(`gen-${record.generation}.json`));
    } catch (error) {
      linkError = error ?? new Error("link failed");
    }
    this.ignore(() => this.deps.io.unlink(tmp));
    if (linkError === null) return { kind: "acquired" };
    const code = errorCode(linkError);
    if (code === "EEXIST") return { kind: "taken" };
    return { kind: "unavailable", reason: code ?? "UNKNOWN" };
  }

  private tmpMissingWithParents(): boolean {
    try {
      this.deps.io.readdir(this.lockDir);
      this.deps.io.readdir(this.at("queue"));
      this.deps.io.readdir(this.at("tmp"));
      return false;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") return false;
      try {
        this.deps.io.readdir(this.lockDir);
        this.deps.io.readdir(this.at("queue"));
        return true;
      } catch {
        return false;
      }
    }
  }

  private repairWaitingTmp(
    record: SnapshotLockRecord & { generation: number },
  ): "repaired" | "retry" | "no" {
    if (!this.tmpMissingWithParents()) return "no";
    const current = this.walk();
    if (current.kind !== "ok") return "no";
    if (current.generation >= record.generation) return "retry";
    if (current.generation < 1 || record.generation !== current.generation + 1) return "no";
    if (
      current.record === null ||
      current.record.generation !== current.generation ||
      (!current.released && this.classify(current.record) !== "stale")
    )
      return "no";
    const claim = this.read(this.at(join("queue", `${record.lockId}.json`)));
    if (
      claim.kind !== "ok" ||
      claim.record.lockId !== record.lockId ||
      claim.record.runner.pid !== record.runner.pid ||
      claim.record.runner.startToken !== record.runner.startToken ||
      claim.record.queuedAt !== record.queuedAt ||
      claim.record.generation !== null
    )
      return "no";
    try {
      this.deps.io.mkdir(this.at("tmp"), false);
      return "repaired";
    } catch (error) {
      return errorCode(error) === "EEXIST" ? "repaired" : "no";
    }
  }

  private repairReleaseTmp(handle: {
    lockId: string;
    generation: number;
  }): "repaired" | "released" | "no" {
    if (!this.tmpMissingWithParents()) return "no";
    const current = this.walk();
    if (current.kind !== "ok" || current.generation !== handle.generation) return "no";
    if (current.released) return current.record?.lockId === handle.lockId ? "released" : "no";
    if (
      current.record === null ||
      current.record.lockId !== handle.lockId ||
      current.record.generation !== handle.generation
    )
      return "no";
    try {
      this.deps.io.mkdir(this.at("tmp"), false);
      return "repaired";
    } catch (error) {
      return errorCode(error) === "EEXIST" ? "repaired" : "no";
    }
  }

  writeHint(lockId: string, generation: number): void {
    const tmp = this.at(join("tmp", `${lockId}.hint`));
    this.ignore(() => {
      this.deps.io.writeFile(tmp, String(generation));
      this.deps.io.rename(tmp, this.at("hint"));
    });
  }

  /** 自分の世代の released の印だけを排他的に作る。失敗は行を出すだけ (手順書 §2.4、I7)。 */
  release(handle: { lockId: string; generation: number }): void {
    const tmp = this.at(join("tmp", `${handle.lockId}.released`));
    let failure: string | null = null;
    try {
      this.deps.io.writeFile(tmp, "");
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        const repaired = this.repairReleaseTmp(handle);
        if (repaired === "released") return;
        if (repaired === "repaired") {
          try {
            this.deps.io.writeFile(tmp, "");
          } catch (retryError) {
            failure = errorCode(retryError) ?? "UNKNOWN";
          }
        } else failure = "ENOENT";
      } else failure = errorCode(error) ?? "UNKNOWN";
    }
    if (failure === null) {
      try {
        this.deps.io.link(tmp, this.at(`released-${handle.generation}`));
      } catch (error) {
        const code = errorCode(error);
        if (code !== "EEXIST") failure = code ?? "UNKNOWN";
      }
    }
    this.ignore(() => this.deps.io.unlink(tmp));
    if (failure !== null)
      this.deps.write(
        `snapshot-lock: release-failed reason=${failure} generation=${handle.generation} lock=${this.lockDir}`,
      );
  }
}
