/** 導入・版上げの失敗時に戻すための、runtime directory の写しと復元。 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { readRegularFileSync } from "../shared/fs.ts";

type RuntimeTreeEntry =
  | { readonly kind: "directory"; readonly mode: number }
  | { readonly kind: "file"; readonly bytes: Buffer; readonly mode: number };
export type RuntimeTreeSnapshot = {
  readonly entries: ReadonlyMap<string, RuntimeTreeEntry>;
} | null;

export function captureRuntimeTree(root: string): RuntimeTreeSnapshot {
  if (!existsSync(root)) return null;
  const rootStat = statSync(root);
  if (!rootStat.isDirectory()) throw new Error("consumer_runtime_setup_snapshot");
  const entries = new Map<string, RuntimeTreeEntry>();
  entries.set("", { kind: "directory", mode: rootStat.mode & 0o777 });
  const visit = (path: string, relativePath: string): void => {
    for (const name of readdirSync(path)) {
      const child = join(path, name);
      const childRelative = join(relativePath, name);
      const file = readRegularFileSync(child);
      if (file.kind === "file") {
        entries.set(childRelative, { kind: "file", bytes: file.bytes, mode: file.mode });
        continue;
      }
      const stat = statSync(child);
      if (!stat.isDirectory()) throw new Error("consumer_runtime_setup_snapshot");
      entries.set(childRelative, { kind: "directory", mode: stat.mode & 0o777 });
      visit(child, childRelative);
    }
  };
  visit(root, "");
  return { entries };
}

export function restoreRuntimeTree(root: string, snapshot: RuntimeTreeSnapshot): void {
  makeRuntimeTreeWritable(root);
  rmSync(root, { recursive: true, force: true });
  if (snapshot === null) return;
  // Recreate the topology writable first. Sealed bundle directories are
  // intentionally read-only (0555); applying those modes before restoring
  // their files makes the rollback fail on POSIX.
  mkdirSync(root, { recursive: true, mode: 0o755 });
  for (const [relativePath, value] of [...snapshot.entries.entries()]
    .filter(([path, entry]) => path !== "" && entry.kind === "directory")
    .sort(([left], [right]) => left.length - right.length)) {
    if (value.kind !== "directory") continue;
    const path = join(root, relativePath);
    mkdirSync(path, { recursive: false, mode: 0o755 });
  }
  for (const [relativePath, value] of snapshot.entries) {
    if (value.kind !== "file") continue;
    const path = join(root, relativePath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value.bytes, { mode: value.mode });
    chmodSync(path, value.mode);
  }
  for (const [relativePath, value] of snapshot.entries) {
    if (value.kind !== "directory") continue;
    chmodSync(join(root, relativePath), value.mode);
  }
}

function makeRuntimeTreeWritable(path: string): void {
  if (!existsSync(path)) return;
  const stat = statSync(path);
  if (stat.isDirectory()) {
    chmodSync(path, 0o755);
    for (const name of readdirSync(path)) makeRuntimeTreeWritable(join(path, name));
  } else if (stat.isFile()) chmodSync(path, 0o644);
}
