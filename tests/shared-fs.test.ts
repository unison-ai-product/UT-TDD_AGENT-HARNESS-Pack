import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ensureDir, readRegularFileSync, writeFileIfAbsentSync } from "../src/shared/fs.ts";
import { removeTestTree } from "./support/temp-tree.ts";

describe("shared fs", () => {
  const mkRoot = () => mkdtempSync(join(tmpdir(), "ut-tdd-shared-fs-"));

  it("U-FS-001: ensureDir creates missing directories", () => {
    const root = mkRoot();
    const target = join(root, "a", "b", "c");
    ensureDir(target, { recursive: true });
    expect(existsSync(target)).toBe(true);
    removeTestTree(root);
  });

  it("U-FS-002: ensureDir does not throw on existing directory", () => {
    const root = mkRoot();
    const target = join(root, "existing");
    mkdirSync(target);
    expect(() => ensureDir(target)).not.toThrow();
    removeTestTree(root);
  });

  it("U-FS-003: ensureDir throws when path is existing file", () => {
    const root = mkRoot();
    const target = join(root, "file.txt");
    writeFileSync(target, "x");
    expect(() => ensureDir(target)).toThrow();
    removeTestTree(root);
  });

  it("readRegularFileSync reports absent, directory and file as values", () => {
    const root = mkRoot();
    const file = join(root, "f.txt");
    writeFileSync(file, "hello");
    expect(readRegularFileSync(join(root, "none"))).toEqual({ kind: "absent" });
    expect(readRegularFileSync(root)).toEqual({ kind: "not-regular" });
    const read = readRegularFileSync(file);
    expect(read.kind === "file" && read.bytes.toString("utf8")).toBe("hello");
    removeTestTree(root);
  });

  it("readRegularFileSync rejectSymlink fails closed on a symlink, even a dangling one", () => {
    const root = mkRoot();
    const file = join(root, "f.txt");
    writeFileSync(file, "hello");
    try {
      symlinkSync(file, join(root, "link"));
      symlinkSync(join(root, "gone"), join(root, "dangling"));
    } catch {
      removeTestTree(root);
      return; // symlink creation is not permitted on this host
    }
    expect(readRegularFileSync(join(root, "link"), { rejectSymlink: true })).toEqual({
      kind: "not-regular",
    });
    expect(readRegularFileSync(join(root, "dangling"), { rejectSymlink: true })).toEqual({
      kind: "not-regular",
    });
    expect(readRegularFileSync(join(root, "dangling"))).toEqual({ kind: "absent" });
    removeTestTree(root);
  });

  it("writeFileIfAbsentSync creates once and never overwrites", () => {
    const root = mkRoot();
    const file = join(root, "f.txt");
    expect(writeFileIfAbsentSync(file, "one")).toBe(true);
    expect(writeFileIfAbsentSync(file, "two")).toBe(false);
    const read = readRegularFileSync(file);
    expect(read.kind === "file" && read.bytes.toString("utf8")).toBe("one");
    removeTestTree(root);
  });

  it.skipIf(process.platform === "win32")(
    "readRegularFileSync rejects a FIFO without blocking",
    () => {
      const root = mkRoot();
      const fifo = join(root, "pipe");
      execFileSync("mkfifo", [fifo]);
      const script =
        'import("./src/shared/fs.ts").then((m) => console.log(m.readRegularFileSync(process.argv[1]).kind))';
      const out = execFileSync(process.execPath, ["-e", script, fifo], {
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(out.trim()).toBe("not-regular");
      removeTestTree(root);
    },
  );
});
