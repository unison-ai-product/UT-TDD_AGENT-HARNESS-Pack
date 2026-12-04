import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { expect } from "vitest";

const sourcePath = "docs/templates/github/common/pack-release-acceptance.yml";
const packPath = ".github/workflows/release-acceptance.yml";

export function seedPackWorkflow(root: string): void {
  const source = join(root, sourcePath);
  const destination = join(root, packPath);
  mkdirSync(dirname(source), { recursive: true });
  mkdirSync(dirname(destination), { recursive: true });
  const workflow = "name: Pack release acceptance\non: workflow_dispatch\n";
  writeFileSync(source, workflow);
  writeFileSync(destination, workflow);
}

export function assertPackWorkflowSource(root: string, revision: string): void {
  const show = (path: string) =>
    execFileSync("git", ["show", `${revision}:${path}`], { cwd: root, windowsHide: true });
  const source = show(sourcePath);
  expect(source.length).toBeGreaterThan(0);
  expect(show(packPath)).toEqual(source);
}

export function assertConsumerWorkflowExcluded(paths: readonly string[]): void {
  expect(paths.length).toBeGreaterThan(0);
  expect(paths).not.toContain(packPath);
}

export function assertInstalledConsumerWorkflow(root: string): void {
  expect(existsSync(join(root, packPath))).toBe(false);
  expect(existsSync(join(root, sourcePath))).toBe(false);
  expect(readFileSync(join(root, ".github/workflows/harness-check.yml"), "utf8")).toContain(
    "harness-check",
  );
}

export function expectBytesNotToContain(
  buffers: Iterable<Buffer>,
  forbidden: Iterable<string>,
): void {
  for (const bytes of buffers) {
    for (const value of forbidden) {
      if (!value || value.length < 4) continue;
      if (bytes.includes(Buffer.from(value, "utf8")))
        throw new Error(`forbidden producer identity bytes: ${JSON.stringify(value)}`);
    }
  }
}

interface TarReadbackEntry {
  readonly path: string;
  readonly mode: "100644" | "100755";
  readonly bytes: Buffer;
}

export function readTarEntries(tarballBytes: Uint8Array): TarReadbackEntry[] {
  const archive = gunzipSync(tarballBytes);
  const entries: TarReadbackEntry[] = [];
  let offset = 0;
  let longName: string | undefined;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const readString = (start: number, length: number) =>
      header
        .subarray(start, start + length)
        .toString("utf8")
        .replace(/\0.*$/s, "");
    const parseOctal = (start: number, length: number) => {
      const value = readString(start, length).trim();
      return value ? Number.parseInt(value, 8) : 0;
    };
    const size = parseOctal(124, 12);
    const type = header[156] ?? 0;
    const name = readString(0, 100);
    const prefix = readString(345, 155);
    const rawPath = longName ?? (prefix ? `${prefix}/${name}` : name);
    longName = undefined;
    const contentStart = offset + 512;
    const content = archive.subarray(contentStart, contentStart + size);
    if (type === 0x4c) {
      longName = content.toString("utf8").replace(/[\0\n]+$/, "");
    } else if (type === 0x78) {
      const pathRecord = content
        .toString("utf8")
        .split("\n")
        .find((line) => line.includes(" path="));
      if (pathRecord) longName = pathRecord.slice(pathRecord.indexOf(" path=") + 6);
    } else if (type === 0 || type === 0x30 || type === 0x37) {
      const path = rawPath.replace(/^\.\//, "");
      if (path && !path.endsWith("/")) {
        const mode = parseOctal(100, 8) & 0o111 ? "100755" : "100644";
        entries.push({ path, mode, bytes: Buffer.from(content) });
      }
    }
    offset = contentStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}

export function assertSourceWorkflowExcluded(paths: readonly string[]): void {
  expect(paths).not.toContain(sourcePath);
}
