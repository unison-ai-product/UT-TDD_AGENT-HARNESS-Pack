/**
 * `ut-tdd regenerate` の file I/O adapter (UTV4-FR-080、L6 §7)。純粋関数 (`regenerate.ts`) へ渡す入力を
 * 実 repo から作り、書き込みは output の file だけに限る。git の stage / commit には触れない。
 */

import {
  type Dirent,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { resolveLogicalRootDoc } from "../shared/dual-root-docs.ts";
import { listLogicalRootFiles } from "../shared/logical-roots.ts";
import { GENERATORS } from "./generators.ts";
import type {
  CommandSurface,
  RegenerateInput,
  RegenerateIo,
  RegisteredEntry,
} from "./regenerate.ts";

export const REGISTRY_PATH = "docs/governance/derived-registry.json";
const HEAD_LINES = 5;

function isInside(path: string): boolean {
  return !(
    path.startsWith("/") ||
    path.includes("\\") ||
    /^[A-Za-z]:/.test(path) ||
    path.split("/").includes("..")
  );
}

/** 存在する最も深い祖先の実体 path が root の実体の内側か (symlink / junction で外へ出ない)。 */
function escapesRoot(root: string, path: string): boolean {
  if (!isInside(path)) return true;
  let probe = join(root, path);
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) return true;
    probe = parent;
  }
  const rel = relative(realpathSync(root), realpathSync(probe));
  return rel.startsWith("..") || isAbsolute(rel);
}

function readText(root: string, path: string): string | null {
  if (!isInside(path) || escapesRoot(root, path)) return null;
  try {
    return readFileSync(join(root, path), "utf8");
  } catch {
    return null;
  }
}

export function loadRegistry(root: string): RegisteredEntry[] {
  const text = readText(root, resolveLogicalRootDoc(root, REGISTRY_PATH));
  if (text === null) return [];
  const parsed = JSON.parse(text) as { entries?: RegisteredEntry[] };
  return parsed.entries ?? [];
}

function listFiles(root: string, dir: string, extensions: RegExp): string[] {
  const found: string[] = [];
  let names: Dirent[] = [];
  try {
    names = readdirSync(join(root, dir), { withFileTypes: true });
  } catch {
    return found;
  }
  for (const name of names) {
    const path = `${dir}/${name.name}`;
    if (name.isDirectory() && name.name !== "node_modules")
      found.push(...listFiles(root, path, extensions));
    else if (name.isFile() && extensions.test(name.name)) found.push(path);
  }
  return found.sort();
}

const SKIPPED_DIRS = new Set(["node_modules", ".git", ".ut-tdd", "dist", "coverage"]);

function markdownFiles(root: string, dir: string): string[] {
  const found: string[] = [];
  let names: Dirent[] = [];
  try {
    names = readdirSync(join(root, dir), { withFileTypes: true });
  } catch {
    return found;
  }
  for (const name of names) {
    const path = dir === "" ? name.name : `${dir}/${name.name}`;
    if (name.isDirectory() && !SKIPPED_DIRS.has(name.name))
      found.push(...markdownFiles(root, path));
    else if (name.isFile() && name.name.endsWith(".md")) found.push(path);
  }
  return found.sort();
}

/** repo の markdown の path と先頭 5 行 (`derived-unregistered` の検出用)。git には触れない。 */
function trackedMarkdown(root: string): { path: string; head: string }[] {
  const files: { path: string; head: string }[] = [];
  for (const path of markdownFiles(root, "")) {
    const text = readText(root, path);
    if (text !== null) files.push({ path, head: text.split("\n").slice(0, HEAD_LINES).join("\n") });
  }
  return files;
}

function commandSurface(root: string, cli: CommandSurface["cli"]): CommandSurface {
  const scripts = listLogicalRootFiles(root, "scripts", /\.(mjs|cjs|js|ts|sh|ps1)$/).flatMap(
    (path) => {
      const text = readText(root, path);
      return text === null ? [] : [{ path, text }];
    },
  );
  const workflows = listFiles(root, ".github/workflows", /\.ya?ml$/).flatMap((path) => {
    const text = readText(root, path);
    return text === null ? [] : [{ name: path.split("/").pop() ?? path, text }];
  });
  const packageText = readText(root, "package.json");
  const packageScripts =
    packageText === null
      ? {}
      : ((JSON.parse(packageText) as { scripts?: Record<string, string> }).scripts ?? {});
  return { cli, scripts, packageScripts, workflows };
}

export function buildRegenerateInput(root: string, cli: CommandSurface["cli"]): RegenerateInput {
  return {
    registry: loadRegistry(root),
    read: (path) =>
      readText(root, path === REGISTRY_PATH ? resolveLogicalRootDoc(root, path) : path),
    escapes: (path) => escapesRoot(root, path),
    generators: GENERATORS,
    commandSurface: commandSurface(root, cli),
    scan: trackedMarkdown(root),
  };
}

export function makeRegenerateIo(root: string): RegenerateIo {
  return {
    writeFile: (path, text) => {
      if (escapesRoot(root, path))
        throw new Error(`regenerate: refusing to write outside the repo: ${path}`);
      const full = join(root, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text, "utf8");
    },
  };
}
