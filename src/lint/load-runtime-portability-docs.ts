import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RuntimePortabilityDoc } from "./runtime-portability.ts";
import { normalizePath } from "./shared.ts";

/**
 * git が無い環境 (zip / tarball 配布、`.git` 不在) 用の filesystem fallback。
 * git ls-files と同じ走査面 (root の3ファイル + src/.claude/hooks/scripts 配下) を列挙する。
 * 既知 prefix のみ降下するので node_modules / dist / .git を走査しない。
 */
function walkRuntimeFiles(repoRoot: string): string[] {
  const acc: string[] = ["package.json", "tsconfig.json", "package-lock.json"];
  const descend = (rel: string): void => {
    const abs = join(repoRoot, rel);
    if (!existsSync(abs)) return;
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const childRel = `${rel}/${entry.name}`;
      if (entry.isDirectory()) descend(childRel);
      else acc.push(childRel);
    }
  };
  for (const prefix of ["src", ".claude/hooks", "scripts"]) descend(prefix);
  return acc;
}

export function loadRuntimePortabilityDocs(
  repoRoot: string = process.cwd(),
): RuntimePortabilityDoc[] {
  let files: string[] = [];
  try {
    files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
      cwd: repoRoot,
      encoding: "utf8",
    })
      .split(/\r?\n/)
      .filter(Boolean);
  } catch {
    // git 不在/失敗時は filesystem を直接走査する (検査面を package.json/tsconfig.json だけに
    // 縮退させない = 配布物でも src/scripts/hooks を被覆する)。
    files = walkRuntimeFiles(repoRoot);
  }
  return files
    .map(normalizePath)
    .filter(
      (path) =>
        path === "package.json" ||
        path === "tsconfig.json" ||
        path === "package-lock.json" ||
        path.startsWith("src/") ||
        path.startsWith(".claude/hooks/") ||
        path.startsWith("scripts/") ||
        path.startsWith("tests/"),
    )
    .filter((path) => !path.startsWith("src/web/") || path.endsWith(".gitkeep"))
    .filter((path) => existsSync(join(repoRoot, path)))
    .map((path) => ({ path, text: readFileSync(join(repoRoot, path), "utf8") }))
    .sort((a, b) => a.path.localeCompare(b.path));
}
