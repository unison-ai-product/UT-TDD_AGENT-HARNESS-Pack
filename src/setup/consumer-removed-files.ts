import { join } from "node:path";
import type { SetupDeps, SetupPlan } from "./index.ts";
import type { ProjectIdentityBootstrapResult } from "./project-identity-bootstrap.ts";

/** 導入先に必ず要る file。doctor の consumer-setup-smoke も同じ一覧を使う。 */
export const SETUP_SMOKE_REQUIRED_FILES = [
  ".ut-tdd/bin/ut-tdd.mjs",
  "AGENTS.md",
  "CLAUDE.md",
  ".claude/CLAUDE.md",
  ".claude/settings.json",
  ".codex/config.toml",
  ".codex/hooks.json",
] as const;

const WORKFLOW_PATH = ".github/workflows/harness-check.yml";
const REQUIRED_PATHS: ReadonlySet<string> = new Set([...SETUP_SMOKE_REQUIRED_FILES, WORKFLOW_PATH]);

/**
 * 導入結果を commit 済みの repo では、無い任意の生成物を利用者が消したものとみなし、計画から外す。
 * 必須の file と team 用の file は外さない (欠落は生成 CI の差分検査に出る)。
 */
export function omitRemovedFiles(
  plan: SetupPlan,
  deps: Pick<SetupDeps, "repoRoot" | "readText">,
  identity: ProjectIdentityBootstrapResult | undefined,
): { readonly plan: SetupPlan; readonly notices: readonly string[] } {
  const missing = (path: string) => deps.readText(join(deps.repoRoot, path)) === null;
  if (!identity?.ok || identity.commitRequired || missing(WORKFLOW_PATH))
    return { plan, notices: [] };
  const removed = plan.files.filter(
    ({ path, category }) =>
      category === "A" && !REQUIRED_PATHS.has(path.replaceAll("\\", "/")) && missing(path),
  );
  if (removed.length === 0) return { plan, notices: [] };
  return {
    plan: { ...plan, files: plan.files.filter((file) => !removed.includes(file)) },
    notices: [
      `次の生成物は、導入済みの repository に無いので作り直しませんでした: ${removed.map(({ path }) => path).join(", ")}`,
    ],
  };
}
