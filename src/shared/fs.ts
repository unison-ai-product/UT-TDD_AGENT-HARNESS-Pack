import type { MakeDirectoryOptions } from "node:fs";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";

export const WIN32_TOLERATED_DIRECTORY_FSYNC_CODES = ["EPERM"] as const;

export interface DirectoryFsyncDeps {
  readonly platform: NodeJS.Platform;
  readonly open?: typeof openSync;
  readonly fsync?: typeof fsyncSync;
  readonly close?: typeof closeSync;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

export function fsyncDirectory(
  path: string,
  deps: DirectoryFsyncDeps = { platform: process.platform },
  purpose: "publish" | "delete" = "publish",
): void {
  const open = deps.open ?? openSync;
  const fsync = deps.fsync ?? fsyncSync;
  const close = deps.close ?? closeSync;
  const fd = open(path, "r");
  try {
    fsync(fd);
  } catch (error) {
    if (
      purpose !== "publish" ||
      deps.platform !== "win32" ||
      !WIN32_TOLERATED_DIRECTORY_FSYNC_CODES.includes(errorCode(error) as "EPERM")
    )
      throw error;
  } finally {
    close(fd);
  }
}

export function fsyncRenamedFile(
  path: string,
  deps: DirectoryFsyncDeps = { platform: process.platform },
): void {
  if (deps.platform !== "win32") return;
  const fd = (deps.open ?? openSync)(path, "r+");
  try {
    (deps.fsync ?? fsyncSync)(fd);
  } finally {
    (deps.close ?? closeSync)(fd);
  }
}

export function ensureDir(path: string, options?: MakeDirectoryOptions): void {
  try {
    mkdirSync(path, options);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== "EEXIST") throw err;
    if (!existsSync(path)) throw err;
    if (!statSync(path).isDirectory()) throw err;
  }
}

export function pathExistsNoFollow(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export type RegularFileRead =
  | { readonly kind: "absent" }
  | { readonly kind: "not-regular" }
  | { readonly kind: "file"; readonly bytes: Buffer; readonly mode: number };

/**
 * Reads a regular file with a single open: the type check and the read both use the
 * descriptor, so the path cannot be swapped between check and use. Absent paths and
 * non-regular files are reported as values; every other error is thrown unchanged.
 * `rejectSymlink` treats a symlink (including a dangling one) as not-regular.
 */
export function readRegularFileSync(
  path: string,
  options: { readonly rejectSymlink?: boolean } = {},
): RegularFileRead {
  let fd: number;
  try {
    // O_NONBLOCK keeps a FIFO with no writer from blocking open(); absent on win32.
    // mode 0o600 is ignored without O_CREAT; it only guarantees owner-only permissions if a create were ever possible.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0), 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EISDIR") return { kind: "not-regular" };
    if (code !== "ENOENT") throw error;
    return options.rejectSymlink && pathExistsNoFollow(path)
      ? { kind: "not-regular" }
      : { kind: "absent" };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { kind: "not-regular" };
    if (options.rejectSymlink) {
      const link = lstatSync(path);
      if (link.isSymbolicLink() || !link.isFile()) return { kind: "not-regular" };
      if (link.ino !== 0 && stat.ino !== 0 && (link.ino !== stat.ino || link.dev !== stat.dev))
        return { kind: "not-regular" };
    }
    return { kind: "file", bytes: readFileSync(fd), mode: stat.mode & 0o777 };
  } finally {
    closeSync(fd);
  }
}

/** Text of a regular, non-symlink file; undefined when absent or not a regular file. */
export function readRegularTextSync(path: string): string | undefined {
  const file = readRegularFileSync(path, { rejectSymlink: true });
  return file.kind === "file" ? file.bytes.toString("utf8") : undefined;
}

/**
 * Creates the file only when absent (`wx`), so no existence pre-check is needed.
 * Returns false when the file already exists; any other error is thrown.
 */
export function writeFileIfAbsentSync(
  path: string,
  data: string | Uint8Array,
  options: { readonly mode?: number } = {},
): boolean {
  try {
    writeFileSync(path, data, { encoding: "utf8", flag: "wx", mode: options.mode });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}
