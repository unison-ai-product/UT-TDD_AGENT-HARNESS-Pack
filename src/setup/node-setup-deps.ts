import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { ensureTrackedHooksPath, isHarnessSourceCheckout } from "../git/hooks-path.ts";
import { GH_COMMAND_TIMEOUT_MS, ghCommandEnv } from "../github/gh-command.ts";
import { placedRootDir } from "../shared/design-root.ts";
import { ensureDir } from "../shared/fs.ts";
import { rebuildHarnessDb } from "../state-db/projection-writer.ts";
import type { SetupDeps } from "./index.ts";
import { bootstrapProjectIdentity } from "./project-identity-bootstrap.ts";
import { BUILTIN_GITHUB_TEMPLATES, type TemplateSet } from "./templates.ts";

/** gh CLI 実行。失敗 (不在/未認証/非0) は {ok:false}。token は扱わない (gh 認証に委譲)。 */
export function nodeGh(args: string[]): { ok: boolean; stdout: string } {
  try {
    const stdout = execFileSync("gh", args, {
      encoding: "utf8",
      timeout: GH_COMMAND_TIMEOUT_MS,
      env: ghCommandEnv(process.env),
      stdio: ["ignore", "pipe", "ignore"],
    });
    return { ok: true, stdout };
  } catch (e) {
    const stdout = (e as { stdout?: string })?.stdout;
    return { ok: false, stdout: typeof stdout === "string" ? stdout : "" };
  }
}

/** 対話確認 (isInteractive 時のみ呼ばれる)。stdin から 1 行同期読取。 */
function nodeConfirm(message: string): boolean {
  process.stderr.write(`${message} [y/N] `);
  try {
    const buf = Buffer.alloc(16);
    const n = readSync(0, buf, 0, 16, null);
    const ans = buf.toString("utf8", 0, n).trim().toLowerCase();
    return ans === "y" || ans === "yes";
  } catch {
    return false;
  }
}

/** product/parts/templates/github/{common,team}/ 配下を TemplateSet (相対名→内容) に読み込む。 */
export function loadTemplates(repoRoot: string): TemplateSet {
  const set: TemplateSet = { ...BUILTIN_GITHUB_TEMPLATES };
  const makeWalker = (root: string) => {
    const walk = (dir: string, target: TemplateSet, prefix = ""): void => {
      if (!existsSync(dir)) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const abs = join(dir, entry.name);
        if (entry.isDirectory()) walk(abs, target, prefix);
        else
          target[`${prefix}${relative(root, abs).split(sep).join("/")}`] = readFileSync(
            abs,
            "utf8",
          );
      }
    };
    return walk;
  };
  const oldGithubRoot = join(repoRoot, "docs", "templates", "github");
  if (isHarnessSourceCheckout(repoRoot)) {
    const movedRoot = placedRootDir("docs/templates/github");
    const newGithubRoot = movedRoot ? join(repoRoot, movedRoot) : oldGithubRoot;
    const newEntries: TemplateSet = {};
    const oldEntries: TemplateSet = {};
    makeWalker(newGithubRoot)(newGithubRoot, newEntries);
    if (newGithubRoot !== oldGithubRoot) {
      makeWalker(oldGithubRoot)(oldGithubRoot, oldEntries);
      Object.assign(set, oldEntries, newEntries);
    } else Object.assign(set, newEntries);
  } else {
    makeWalker(oldGithubRoot)(oldGithubRoot, set);
  }
  const adapterRoot = join(repoRoot, "docs", "templates", "adapter");
  makeWalker(adapterRoot)(adapterRoot, set, "adapter/");
  return set;
}

export function nodeSetupDeps(repoRoot: string): SetupDeps {
  return {
    repoRoot,
    now: () => new Date().toISOString(),
    gh: nodeGh,
    readText: (p) => (existsSync(p) ? readFileSync(p, "utf8") : null),
    writeText: (p, c) => {
      ensureDir(dirname(p), { recursive: true });
      writeFileSync(p, c);
    },
    confirm: nodeConfirm,
    isInteractive: Boolean(process.stdin.isTTY) && Boolean(process.stderr.isTTY) && !process.env.CI,
    templates: loadTemplates(repoRoot),
    bootstrapProjectIdentity: () => bootstrapProjectIdentity(repoRoot),
    initializeHarnessDb: () => {
      rebuildHarnessDb({ repoRoot, skipTokenTelemetry: true });
    },
    ensureGitHooksPath: (explicit) => ensureTrackedHooksPath(repoRoot, { explicit }),
  };
}
