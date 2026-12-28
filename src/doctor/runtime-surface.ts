import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type HooksPathReader,
  pointsAtLegacyHooks,
  pointsAtTrackedHooks,
  readCoreHooksPath,
  trackedHooksPath,
} from "../git/hooks-path.ts";
import { hasHookCompatPair } from "../git/logical-root-placement.ts";
import {
  analyzeCodexHookAdapter,
  codexHookAdapterMessages,
  loadCodexHookAdapterInput,
} from "../lint/codex-hook-adapter.ts";
import {
  analyzeGithubCiPolicy,
  loadGithubCiPolicyDocs,
  resolveGithubCiRuntimeProfile,
} from "../lint/github-ci-policy.ts";
import { githubCiPolicyMessages } from "../lint/github-ci-policy-messages.ts";
import {
  analyzeProjectHooks,
  loadProjectHookDocs,
  projectHookMessages,
} from "../lint/project-hook.ts";
import { BUILTIN_GITHUB_TEMPLATES } from "../setup/templates.ts";

export interface RuntimeSurfaceDeps {
  repoRoot: string;
  readText: (path: string) => string | null;
}

/**
 * FR-084: tracked hook (`dev/scripts/git-hooks`) が有効かの advisory。未設定でも CI (fresh checkout) を
 * 落とさないよう ok は常に true とし、設定漏れは message で知らせる。
 */
export function checkGitHooksPath(
  repoRoot: string,
  read: HooksPathReader = readCoreHooksPath,
): { messages: string[]; ok: boolean } {
  const path = trackedHooksPath(repoRoot);
  if (!existsSync(join(repoRoot, path))) {
    return { messages: [`git-hooks-path - OK (${path} なし、対象外)`], ok: true };
  }
  const configured = read(repoRoot);
  if (pointsAtTrackedHooks(configured, repoRoot)) {
    return { messages: [`git-hooks-path - OK (core.hooksPath=${configured})`], ok: true };
  }
  // 移動前の値のままでも、旧 path の入口がそろっていれば hook は動く (Issue #2868)。設定は worktree 間で
  // 共有され、変えると移動前の配置の worktree の hook が止まるので、変更の手順は案内しない。
  if (pointsAtLegacyHooks(configured, repoRoot) && hasHookCompatPair(repoRoot)) {
    return {
      messages: [
        `git-hooks-path - OK (core.hooksPath=${configured}、互換の入口で動きます。この設定のまま使えます)`,
      ],
      ok: true,
    };
  }
  // setup は既存の値を上書きしないので、値があるときは git config を案内する。
  const enable =
    configured === null
      ? "ut-tdd setup --enable-git-hooks (harness source の checkout では ut-tdd setup だけでも設定されます)"
      : `git config --local core.hooksPath ${path} (ut-tdd setup は既存の値を上書きしません)`;
  return {
    messages: [
      `git-hooks-path - advisory: core.hooksPath=${configured ?? "(未設定)"} は ${path} を指していません (tracked の commit-msg と pre-push autofix が動きません)。有効化の手順: ${enable}`,
    ],
    ok: true,
  };
}

export function checkProjectHooks(repoRoot: string): { messages: string[]; ok: boolean } {
  if (!existsSync(repoRoot)) {
    return { messages: ["project-hook - violation: repo root could not be read"], ok: false };
  }
  try {
    const r = analyzeProjectHooks(loadProjectHookDocs(repoRoot));
    return { messages: projectHookMessages(r), ok: r.ok };
  } catch {
    return {
      messages: ["project-hook - violation: project hook settings could not be read"],
      ok: false,
    };
  }
}

export function checkGithubCiPolicy(repoRoot: string): { messages: string[]; ok: boolean } {
  if (!existsSync(repoRoot)) {
    return { messages: ["github-ci-policy - violation: repo root could not be read"], ok: false };
  }
  try {
    const r = analyzeGithubCiPolicy(
      loadGithubCiPolicyDocs({
        repoRoot,
        runtimeProfile: resolveGithubCiRuntimeProfile(repoRoot),
        setupBuiltinWorkflow: BUILTIN_GITHUB_TEMPLATES["common/harness-check.yml"],
      }),
    );
    return { messages: githubCiPolicyMessages(r), ok: r.ok };
  } catch {
    return {
      messages: ["github-ci-policy - violation: GitHub workflow policy could not be read"],
      ok: false,
    };
  }
}

export function checkCodexHookAdapter(repoRoot: string): { messages: string[]; ok: boolean } {
  if (!existsSync(repoRoot)) {
    return { messages: ["codex-hook-adapter - violation: repo root could not be read"], ok: false };
  }
  try {
    const r = analyzeCodexHookAdapter(loadCodexHookAdapterInput(repoRoot));
    return { messages: codexHookAdapterMessages(r), ok: r.ok };
  } catch {
    return {
      messages: ["codex-hook-adapter - violation: Codex hooks.json could not be read"],
      ok: false,
    };
  }
}

export function checkCodexWrapperParity(deps: RuntimeSurfaceDeps): {
  messages: string[];
  ok: boolean;
} {
  if (!existsSync(deps.repoRoot)) {
    return {
      messages: ["codex-wrapper-parity - violation: repo root could not be read"],
      ok: false,
    };
  }

  const requiredFiles = [
    join(deps.repoRoot, ".claude", "settings.json"),
    join(deps.repoRoot, "src", "runtime", "adapter.ts"),
    join(deps.repoRoot, "src", "runtime", "adapter-policy.ts"),
    join(deps.repoRoot, "dev/tests", "runtime-hook-entrypoints.test.ts"),
    join(deps.repoRoot, "dev/tests", "runtime-adapter.test.ts"),
    join(
      deps.repoRoot,
      "dev",
      "docs",
      "test-design",
      "harness",
      "L7-unit",
      "L7-unit-test-design.md",
    ),
  ];
  const reads = new Map(requiredFiles.map((path) => [path, deps.readText(path)]));
  const missing = requiredFiles.filter((path) => reads.get(path) === null);
  if (missing.length > 0) {
    return {
      messages: [
        `codex-wrapper-parity - violation: parity evidence could not be read (${missing
          .map((path) => path.replace(`${deps.repoRoot}\\`, "").replace(`${deps.repoRoot}/`, ""))
          .join(", ")})`,
      ],
      ok: false,
    };
  }

  const settings = reads.get(requiredFiles[0]) ?? "";
  const adapter = reads.get(requiredFiles[1]) ?? "";
  const adapterPolicy = reads.get(requiredFiles[2]) ?? "";
  const hookTests = reads.get(requiredFiles[3]) ?? "";
  const adapterTests = reads.get(requiredFiles[4]) ?? "";
  const testDesign = reads.get(requiredFiles[5]) ?? "";
  const violations: string[] = [];
  const projectHooks = analyzeProjectHooks([{ file: requiredFiles[0], content: settings }]);
  if (!projectHooks.ok) {
    for (const violation of projectHooks.violations) {
      violations.push(
        `Claude project hook invocation invalid: ${violation.hook ?? "settings"}:${violation.reason}`,
      );
    }
  }

  const adapterUsesCodexPolicy =
    adapter.includes("CODEX_STDIN_ARGS") &&
    adapterPolicy.includes('CODEX_STDIN_ARGS = ["exec", "-"]');
  if (!/\?\s*\[\s*"exec"[\s\S]*"-"\s*\]/.test(adapter) && !adapterUsesCodexPolicy) {
    violations.push("Codex adapter args must use fixed `exec -` stdin sentinel");
  }
  if (!/stdin:\s*(intent\.task|formatAdapterPrompt\(intent\.task,)/.test(adapter)) {
    violations.push("Codex/Claude adapter task text must be carried by stdin");
  }
  const codexWrapperTests = [
    "ut-tdd codex --execute records the same session lifecycle through the adapter wrapper",
    "ut-tdd codex --task-file feeds file content through the same adapter wrapper",
    "ut-tdd codex records wrapper lifecycle without resolving a current PLAN",
  ];
  for (const testName of codexWrapperTests) {
    if (!hookTests.includes(testName)) {
      violations.push(`Codex wrapper lifecycle test missing: ${testName}`);
    }
  }

  if (!adapterTests.includes("U-ADAPTER-007") || !adapterTests.includes("U-ADAPTER-008")) {
    violations.push("runtime adapter stdin oracles U-ADAPTER-007/U-ADAPTER-008 must be cited");
  }
  if (!testDesign.includes("U-ADAPTER-009")) {
    violations.push("U-ADAPTER-009 codex-wrapper-parity oracle must be documented");
  }

  if (violations.length > 0) {
    return {
      messages: violations.map((violation) => `codex-wrapper-parity - violation: ${violation}`),
      ok: false,
    };
  }

  return {
    messages: [
      "codex-wrapper-parity - OK (claude_hooks=project-settings, codex=ut-tdd-wrapper-lifecycle, adapter=stdin)",
    ],
    ok: true,
  };
}
