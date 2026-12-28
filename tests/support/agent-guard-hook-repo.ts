import { copyFileSync, cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { collectHookGitClosure } from "./hook-git-entry-closure.ts";

const HOOK_ENTRY = ".claude/hooks/agent-guard.ts";
/** hook の `import "zod"` (ESM) が読まない directory。TypeScript の原本と、別の入口 (v3 / mini)。 */
const ZOD_UNUSED_DIRS = new Set(["src", "v3", "mini", "v4-mini"]);

function isZodRuntimePath(path: string): boolean {
  const name = basename(path);
  if (ZOD_UNUSED_DIRS.has(name)) return false;
  // 拡張子なしは directory (LICENSE も通るが 1 file)。型定義と CommonJS 版は ESM の実行に要らない。
  return name === "package.json" || extname(name) === "" || extname(name) === ".js";
}

/**
 * hook の実物と、その実行に要る file だけを持ち、`.claude/agents/` を持たない一時 repo を作る (#1809)。
 * repo 側は import graph から求めるので、hook の import が増えれば複製する file も追従する。
 * 不足があれば hook は ERR_MODULE_NOT_FOUND (exit 1) になり、exit 0 / 2 を期待する oracle が落ちる。
 */
export function createAgentGuardHookRepo(root: string, prefix: string): string {
  const files = [...collectHookGitClosure(root, [HOOK_ENTRY]).files.keys()];
  const repo = mkdtempSync(join(tmpdir(), prefix));
  for (const file of files) {
    mkdirSync(join(repo, dirname(file)), { recursive: true });
    copyFileSync(join(root, file), join(repo, file));
  }
  cpSync(join(root, "node_modules", "zod"), join(repo, "node_modules", "zod"), {
    recursive: true,
    filter: isZodRuntimePath,
  });
  // Codex の spawn 検査が engine の版の比較に使う。依存を持たない小さい package なので全体を複製する。
  cpSync(join(root, "node_modules", "semver"), join(repo, "node_modules", "semver"), {
    recursive: true,
  });
  writeFileSync(join(repo, "package.json"), '{"type":"module"}\n', "utf8");
  return repo;
}
