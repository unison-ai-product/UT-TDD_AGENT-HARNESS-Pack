import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const cpSyncSpy = vi.hoisted(() => vi.fn());

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  cpSyncSpy.mockImplementation(actual.cpSync);
  return { ...actual, cpSync: cpSyncSpy };
});

const { copyCleanDistributionArtifact } = await import("../src/cli/distribution-pack-sync.ts");

const roots: string[] = [];
function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "ut-tdd-pack-copy-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  cpSyncSpy.mockClear();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("CANDIDATE-U-DOCSECRET-006a: clean Pack artifact copy", () => {
  it("copies a regular file byte-for-byte without the cpSync recursive path check (Windows CI cost)", () => {
    const src = tempRoot();
    const dst = tempRoot();
    mkdirSync(join(src, "docs"), { recursive: true });
    writeFileSync(join(src, "docs", "a.md"), "alpha\n", "utf8");

    copyCleanDistributionArtifact({
      sourceRoot: src,
      sourcePath: "docs/a.md",
      targetRoot: dst,
      artifactPath: "out/a.md",
    });

    expect(readFileSync(join(dst, "out", "a.md"), "utf8")).toBe("alpha\n");
    expect(cpSyncSpy).not.toHaveBeenCalled();
  });

  it("still copies a directory source recursively", () => {
    const src = tempRoot();
    const dst = tempRoot();
    mkdirSync(join(src, "dir", "sub"), { recursive: true });
    writeFileSync(join(src, "dir", "sub", "b.txt"), "beta", "utf8");

    copyCleanDistributionArtifact({
      sourceRoot: src,
      sourcePath: "dir",
      targetRoot: dst,
      artifactPath: "dir",
    });

    expect(existsSync(join(dst, "dir", "sub", "b.txt"))).toBe(true);
    expect(cpSyncSpy).toHaveBeenCalledTimes(1);
  });
});

describe("CANDIDATE-U-DOCSECRET-006b: copy replaces the destination instead of writing through a hardlink", () => {
  it("does not overwrite the file a hardlinked destination points to", () => {
    const src = tempRoot();
    const dst = tempRoot();
    writeFileSync(join(src, "a.md"), "new", "utf8");
    writeFileSync(join(dst, "victim.md"), "old", "utf8");
    linkSync(join(dst, "victim.md"), join(dst, "a.md"));

    copyCleanDistributionArtifact({
      sourceRoot: src,
      sourcePath: "a.md",
      targetRoot: dst,
      artifactPath: "a.md",
    });

    expect(readFileSync(join(dst, "a.md"), "utf8")).toBe("new");
    expect(readFileSync(join(dst, "victim.md"), "utf8")).toBe("old");
  });
});
