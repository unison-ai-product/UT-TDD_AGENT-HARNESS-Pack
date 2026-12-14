/**
 * snapshot の公開 (L6 record-schema-update-gate.md §4 手順 5) の fs の呼び出しを記録し、
 * 1 か所に失敗を注入する spy。`<runtime_root>/record-schema/` と `active.json` に向く呼び出しだけを見る。
 */
export type SnapshotIoEvent =
  | { op: "open"; path: string; flags: string }
  | { op: "write"; path: string }
  | { op: "fsync"; path: string }
  | { op: "close"; path: string }
  | { op: "rename"; from: string; to: string }
  | { op: "remove"; path: string };

export type SnapshotFault =
  | "fsyncTemp"
  | "writeTemp"
  | "renameSnapshot"
  | "fsyncDirectory"
  | "removeTemp"
  | "removeSnapshot"
  | "refsyncDirectory"
  // r4 (L7 018 の platform 系統): 符号つきの注入。
  | "fsyncDirectoryEperm" // 最初の directory の fd の fsync を EPERM で失敗させる (c-p / c-w1)
  | "openDirectoryEperm" // 最初の directory の open を EPERM で失敗させる (c-w3)
  | "refsyncDirectoryEperm" // 削除の後の再度の directory の fsync だけ EPERM (c-w4)
  | "fsyncPublishedFile"; // rename 先の file の fd の fsync を EIO で失敗させる (d)

export const snapshotIo = {
  enabled: false,
  events: [] as SnapshotIoEvent[],
  faults: new Set<SnapshotFault>(),
  directoryFsyncs: 0,
  directoryOpens: 0,
  /** 実際に発火した失敗の注入 (発火した順)。fault の設定だけでは発火を保証しない。 */
  fired: [] as SnapshotFault[],
};

export function resetSnapshotIo(faults: SnapshotFault[] = []): void {
  snapshotIo.enabled = true;
  snapshotIo.events = [];
  snapshotIo.faults = new Set(faults);
  snapshotIo.directoryFsyncs = 0;
  snapshotIo.directoryOpens = 0;
  snapshotIo.fired = [];
}

const norm = (value: unknown) => String(value).replaceAll("\\", "/");
const isSnapshotDir = (path: string) => /\/record-schema\/?$/.test(path);
const isSnapshotPath = (path: string) => /\/record-schema\//.test(path);
const isTemp = (path: string) => isSnapshotPath(path) && path.endsWith(".tmp");
const isPublishedFile = (path: string) => isSnapshotPath(path) && path.endsWith(".json");
const isPointer = (path: string) => path.endsWith("/activation/active.json");
const watched = (path: string) => isSnapshotDir(path) || isSnapshotPath(path) || isPointer(path);

export function createRecordSchemaSnapshotFsSpy(actual: typeof import("node:fs")) {
  const fdPaths = new Map<number, string>();
  const hostOnlyDirectoryFds = new Set<number>();
  const fail = (fault: SnapshotFault, code = "EIO") => {
    snapshotIo.fired.push(fault);
    const error = Object.assign(new Error(`injected ${fault}`), { code });
    throw error;
  };
  const remove = (target: unknown) => {
    const path = norm(target);
    if (snapshotIo.enabled && isSnapshotPath(path)) {
      snapshotIo.events.push({ op: "remove", path });
      if (isTemp(path) && snapshotIo.faults.has("removeTemp")) fail("removeTemp");
      if (!isTemp(path) && snapshotIo.faults.has("removeSnapshot")) fail("removeSnapshot");
    }
  };
  return {
    ...actual,
    openSync: ((path: unknown, flags?: unknown, mode?: unknown) => {
      const p = norm(path);
      if (snapshotIo.enabled && isSnapshotDir(p)) {
        snapshotIo.directoryOpens += 1;
        if (snapshotIo.directoryOpens === 1 && snapshotIo.faults.has("openDirectoryEperm"))
          fail("openDirectoryEperm", "EPERM");
      }
      const fd = actual.openSync(path as string, flags as string, mode as number);
      if (
        process.platform === "win32" &&
        p.includes("/.ut-tdd/runtime/") &&
        !isSnapshotDir(p) &&
        actual.fstatSync(fd).isDirectory()
      )
        hostOnlyDirectoryFds.add(fd);
      if (snapshotIo.enabled && watched(p)) {
        fdPaths.set(fd, p);
        snapshotIo.events.push({ op: "open", path: p, flags: String(flags ?? "r") });
      }
      return fd;
    }) as typeof actual.openSync,
    writeSync: ((fd: number, ...rest: unknown[]) => {
      const p = fdPaths.get(fd);
      if (snapshotIo.enabled && p) snapshotIo.events.push({ op: "write", path: p });
      return (actual.writeSync as (...args: unknown[]) => number)(fd, ...rest);
    }) as typeof actual.writeSync,
    writeFileSync: ((target: unknown, ...rest: unknown[]) => {
      const p = typeof target === "number" ? fdPaths.get(target) : norm(target);
      if (snapshotIo.enabled && p && watched(p)) {
        snapshotIo.events.push({ op: "write", path: p });
        if (isTemp(p) && snapshotIo.faults.has("writeTemp")) fail("writeTemp");
      }
      return (actual.writeFileSync as (...args: unknown[]) => void)(target, ...rest);
    }) as typeof actual.writeFileSync,
    fsyncSync: ((fd: number) => {
      const p = fdPaths.get(fd);
      if (hostOnlyDirectoryFds.has(fd)) return undefined;
      if (snapshotIo.enabled && p) {
        snapshotIo.events.push({ op: "fsync", path: p });
        if (isTemp(p) && snapshotIo.faults.has("fsyncTemp")) fail("fsyncTemp");
        if (isPublishedFile(p) && snapshotIo.faults.has("fsyncPublishedFile"))
          fail("fsyncPublishedFile");
        if (isSnapshotDir(p)) {
          snapshotIo.directoryFsyncs += 1;
          const n = snapshotIo.directoryFsyncs;
          if (n === 1 && snapshotIo.faults.has("fsyncDirectory")) fail("fsyncDirectory");
          if (n === 1 && snapshotIo.faults.has("fsyncDirectoryEperm"))
            fail("fsyncDirectoryEperm", "EPERM");
          if (n === 2 && snapshotIo.faults.has("refsyncDirectory")) fail("refsyncDirectory");
          if (n === 2 && snapshotIo.faults.has("refsyncDirectoryEperm"))
            fail("refsyncDirectoryEperm", "EPERM");
          // 失敗を注入しない directory の fd の fsync は成功を返し、実 OS へ渡さない (L7 §2)。
          return undefined;
        }
      }
      return actual.fsyncSync(fd);
    }) as typeof actual.fsyncSync,
    closeSync: ((fd: number) => {
      const p = fdPaths.get(fd);
      hostOnlyDirectoryFds.delete(fd);
      if (snapshotIo.enabled && p) snapshotIo.events.push({ op: "close", path: p });
      fdPaths.delete(fd);
      return actual.closeSync(fd);
    }) as typeof actual.closeSync,
    renameSync: ((from: unknown, to: unknown) => {
      const f = norm(from);
      const t = norm(to);
      if (snapshotIo.enabled && (watched(f) || watched(t))) {
        snapshotIo.events.push({ op: "rename", from: f, to: t });
        if (isTemp(f) && isSnapshotPath(t) && snapshotIo.faults.has("renameSnapshot"))
          fail("renameSnapshot");
      }
      return actual.renameSync(from as string, to as string);
    }) as typeof actual.renameSync,
    rmSync: ((target: unknown, options?: unknown) => {
      remove(target);
      return actual.rmSync(target as string, options as never);
    }) as typeof actual.rmSync,
    unlinkSync: ((target: unknown) => {
      remove(target);
      return actual.unlinkSync(target as string);
    }) as typeof actual.unlinkSync,
  };
}

/** 記録した events から、pointer の rename (active.json を移動先とする) を数える。 */
export function pointerRenames(): number {
  return snapshotIo.events.filter((event) => event.op === "rename" && isPointer(event.to)).length;
}
