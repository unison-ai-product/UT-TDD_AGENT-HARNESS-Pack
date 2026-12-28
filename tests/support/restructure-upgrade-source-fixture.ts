import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export type FixtureMutation =
  | { kind: "edit"; path: string; contents: string }
  | { kind: "stage-restore"; path: string; stagedContents: string; restoredContents: string }
  | { kind: "skip-worktree-remove"; path: string; directory?: string }
  | { kind: "untracked"; path: string; contents: Buffer };

export type FixtureFile = { path: string; contents: Buffer; mode: "100644" | "100755" | "120000" };

function gitBlobId(root: string, path: string): string {
  const result = spawnSync("git", ["hash-object", "--no-filters", join(root, ...path.split("/"))], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(`fixture git hash-object failed: ${result.stderr}`);
  return result.stdout.trim();
}

export function fixtureSource(
  tablePath: string | undefined,
  tableBytes: Buffer | undefined,
  existing: Array<string | FixtureFile>,
  mutation?: FixtureMutation,
) {
  const root = mkdtempSync(join(tmpdir(), "rstup-p0-"));
  const globalConfigRoot = mkdtempSync(join(tmpdir(), "rstup-git-config-"));
  const globalConfig = join(globalConfigRoot, "config");
  const isolatedHooks = join(root, "isolated-hooks");
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: globalConfig,
  };
  writeFileSync(globalConfig, "");
  mkdirSync(isolatedHooks);
  writeFileSync(join(root, "README.md"), "# fixture\n");
  if (tablePath && tableBytes) {
    const target = join(root, ...tablePath.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, tableBytes);
  }
  const files = existing.map(
    (file): FixtureFile =>
      typeof file === "string" ? { path: file, contents: Buffer.from("x"), mode: "100644" } : file,
  );
  for (const { path, contents, mode } of files) {
    const target = join(root, ...path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents, { mode: mode === "100755" ? 0o755 : 0o644 });
  }
  // Windows でも同じ mode を記録するため、index に直接書く。symlink は本文が link 先の通常 file として置く。
  const modeSteps = files
    .filter(({ mode }) => mode !== "100644")
    .map(({ path, mode }) =>
      mode === "100755"
        ? ["update-index", "--chmod=+x", "--", path]
        : ["update-index", "--cacheinfo", `120000,${gitBlobId(root, path)},${path}`],
    );
  try {
    for (const args of [
      ["init", "--quiet", "--initial-branch=main"],
      ["config", "user.name", "UT-TDD test"],
      ["config", "user.email", "test@example.invalid"],
      ["config", "core.autocrlf", "false"],
      ["config", "core.hooksPath", isolatedHooks],
      ["config", "core.symlinks", "false"],
      ["add", "-A"],
      ...modeSteps,
      ["commit", "--quiet", "-m", "fixture"],
    ]) {
      const result = spawnSync("git", args, {
        cwd: root,
        env,
        encoding: "utf8",
        windowsHide: true,
      });
      if (result.status !== 0) throw new Error(`fixture git ${args[0]} failed: ${result.stderr}`);
    }
  } finally {
    rmSync(globalConfigRoot, { recursive: true, force: true });
  }
  if (mutation?.kind === "untracked") {
    const target = join(root, ...mutation.path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, mutation.contents);
  } else if (mutation?.kind === "edit") {
    writeFileSync(join(root, ...mutation.path.split("/")), mutation.contents);
  } else if (mutation?.kind === "stage-restore") {
    const target = join(root, ...mutation.path.split("/"));
    writeFileSync(target, mutation.stagedContents);
    const result = spawnSync("git", ["add", "--", mutation.path], {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
    });
    if (result.status !== 0) throw new Error(`fixture git add failed: ${result.stderr}`);
    writeFileSync(target, mutation.restoredContents);
  } else if (mutation?.kind === "skip-worktree-remove") {
    const result = spawnSync("git", ["update-index", "--skip-worktree", "--", mutation.path], {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
    });
    if (result.status !== 0) throw new Error(`fixture git update-index failed: ${result.stderr}`);
    rmSync(join(root, ...mutation.path.split("/")));
    if (mutation.directory)
      rmSync(join(root, ...mutation.directory.split("/")), { recursive: true, force: true });
  }
  return root;
}

export function nonRepoSource(tablePath: string, tableBytes: Buffer, existing: string[]) {
  const root = mkdtempSync(join(tmpdir(), "rstup-no-git-"));
  for (const [path, bytes] of [
    [tablePath, tableBytes] as const,
    ...existing.map((path) => [path, Buffer.from("x")] as const),
  ]) {
    const target = join(root, ...path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
  return root;
}

// 7d91b6521 identified the removed empty-source fixture; reconstruct it here for source-only cases.
export function emptyFileSource(existing: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "rstup-src-"));
  for (const rel of existing) {
    const path = join(root, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "x");
  }
  return root;
}
