import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isHarnessSourceCheckout } from "../git/hooks-path.ts";
import { withoutHookCompat } from "../git/logical-root-placement.ts";
import { toLogicalPath } from "../shared/logical-roots.ts";
import { listScopeFiles, logicalName } from "../shared/logical-scan.ts";
import type { RuntimePortabilityDoc } from "./runtime-portability.ts";
import { normalizePath } from "./shared.ts";

/**
 * git が無い環境 (zip / tarball 配布、`.git` 不在) 用の filesystem fallback。
 * git ls-files と同じ走査面 (root の3ファイル + src/.claude/hooks/scripts/tests 配下) を列挙する。
 * 既知 prefix のみ降下するので node_modules / dist / .git を走査しない。
 */
function walkRuntimeFiles(repoRoot: string): string[] {
  return [
    "package.json",
    "tsconfig.json",
    "package-lock.json",
    ...["src", ".claude/hooks", "scripts", "tests"].flatMap((scope) =>
      listScopeFiles(repoRoot, scope, /./),
    ),
  ];
}

/**
 * 本体の検査対象の停止条件 (logical-path-roots.md §4)。移動で対象が消えたことと、
 * 旧・新の両方に同じ論理名があることを合格にしない。内容が同じでも重複は例外。
 */
function assertHarnessRoots(docs: { path: string; logical: string }[]): void {
  const byLogical = new Map<string, string>();
  for (const { path, logical } of docs) {
    const first = byLogical.get(logical);
    if (first !== undefined)
      throw new Error(`logical_root_duplicate: ${logical} (${first}, ${path})`);
    byLogical.set(logical, path);
  }
  for (const prefix of ["dev/scripts/", "dev/tests/"].map(logicalName)) {
    if (!docs.some(({ logical }) => logical.startsWith(prefix)))
      throw new Error(`logical_root_empty: ${prefix}`);
  }
}

export function loadRuntimePortabilityDocs(
  repoRoot: string = process.cwd(),
): RuntimePortabilityDoc[] {
  const harness = isHarnessSourceCheckout(repoRoot);
  let files: string[] = [];
  try {
    // -z: 引用された名前は実在確認で落ち、旧側の 3 本目を見逃す。
    files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: repoRoot,
      encoding: "utf8",
    })
      .split("\0")
      .filter(Boolean);
  } catch {
    // git 不在/失敗時は filesystem を直接走査する (検査面を package.json/tsconfig.json だけに
    // 縮退させない = 配布物でも src/scripts/hooks を被覆する)。
    files = walkRuntimeFiles(repoRoot);
  }
  const scanned = ["src/", ".claude/hooks/", "dev/scripts/", "dev/tests/"].map(logicalName);
  const present = files.map(normalizePath).filter((path) => existsSync(join(repoRoot, path)));
  const docs = (harness ? withoutHookCompat(present) : present)
    .map((path) => ({ path, logical: toLogicalPath(path, harness) }))
    .filter(
      ({ path, logical }) =>
        path === "package.json" ||
        path === "tsconfig.json" ||
        path === "package-lock.json" ||
        scanned.some((prefix) => logical.startsWith(prefix)),
    )
    .filter(({ path }) => !path.startsWith("src/web/") || path.endsWith(".gitkeep"));
  if (harness) assertHarnessRoots(docs);
  return docs
    .map(({ path, logical }) => ({
      path,
      ...(logical === path ? {} : { logicalPath: logical }),
      text: readFileSync(join(repoRoot, path), "utf8"),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
}
