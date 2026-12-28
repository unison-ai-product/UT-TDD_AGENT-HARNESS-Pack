import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { resolveRepositoryRoot } from "../../src/feedback/repository-root.ts";
import { claudeProjectSlug } from "../../src/state-db/token-tracker.ts";

// strict review は author / reviewer の private memory の保存先が解決でき、かつ別であることを要求する
// (#2480 AC-063 c)。実 home に依存させないため、一時 home に両 family の保存先を作って HOME を差し替え、
// test の終了時に戻す。repoRoot をそのまま返すので、既存の引数の位置で包んで使える。
export function withReviewHome(repoRoot: string): string {
  const home = mkdtempSync(join(tmpdir(), "ut-tdd-review-home-"));
  const slug = claudeProjectSlug(resolveRepositoryRoot(repoRoot));
  mkdirSync(join(home, ".claude", "projects", slug, "memory"), { recursive: true });
  mkdirSync(join(home, ".codex", "memories"), { recursive: true });
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  onTestFinished(() => {
    for (const key of ["HOME", "USERPROFILE"] as const) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(home, { recursive: true, force: true });
  });
  return repoRoot;
}

// CI には claude / codex が無い。解決先として存在するファイルを指し、起動は test の spawn 注入が受ける
// (L6 provider-command-resolution §3)。test の終了時に環境変数を戻す。
export function useFakeProviderBins(): void {
  const dir = mkdtempSync(join(tmpdir(), "ut-tdd-fake-bins-"));
  const fake = join(dir, "provider");
  writeFileSync(fake, "");
  const keys = ["UT_TDD_CODEX_BIN", "UT_TDD_CLAUDE_BIN"] as const;
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) process.env[key] = fake;
  onTestFinished(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });
}

// 隔離した canary の home 一式を作り、home を返す。strict review は private memory の保存先 (claude / codex)
// が実在することを要求する (#2480 AC-063 c) ので、consumer (`<root>/consumer`) の保存先も作る。
export function prepareIsolatedHomes(root: string): string {
  const home = join(root, "home");
  const slug = claudeProjectSlug(join(realpathSync.native(root), "consumer"));
  for (const directory of [
    home,
    join(root, "appdata"),
    join(root, "localappdata"),
    join(root, "codex-home"),
    join(home, ".claude", "projects", slug, "memory"),
    join(home, ".codex", "memories"),
  ])
    mkdirSync(directory, { recursive: true });
  return home;
}
