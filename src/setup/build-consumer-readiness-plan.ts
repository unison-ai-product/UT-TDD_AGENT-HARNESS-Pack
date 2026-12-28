import { satisfies, valid, validRange } from "semver";
import type {
  ConsumerNodeRuntimeReadinessInput,
  ConsumerRuntimeDenyReason,
} from "./consumer-node-runtime.ts";
import { validateConsumerReadiness } from "./consumer-node-runtime.ts";
import { DEFAULT_PACK_REPO } from "./distribution-constants.ts";
import { COMMON_FILES } from "./templates.ts";

export interface ConsumerReadinessPlan {
  ok: boolean;
  checks: { name: string; ok: boolean; message: string }[];
  mode: "standalone" | "claude-only" | "codex-only" | "hybrid";
  workspace: {
    repoRoot: string;
    packageRoot: string;
    monorepo: boolean;
  };
  ci: {
    workflow: ".github/workflows/harness-check.yml";
    requires: string[];
    forkPullRequestSecrets: "not-required";
  };
  rollback: {
    managedPaths: string[];
    backupRequired: boolean;
    commands: string[];
  };
  contracts: {
    semver: string;
    tagPin: string;
    stable: string[];
  };
  smokeScenarios: string[];
  /** Consumer-local sealed runtime is the authority when supplied by setup. */
  consumerRuntime?: { ok: boolean; reason?: ConsumerRuntimeDenyReason };
}

function normalizeDistributionPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\/+/, "");
}

function satisfiesRequiredNode(version: string | null, required: string | null): boolean {
  const observed = version?.trim();
  const range = required?.trim();
  return Boolean(
    observed && range && valid(observed) && validRange(range) && satisfies(observed, range),
  );
}

export function buildConsumerReadinessPlan(input: {
  nodeVersion: string | null;
  requiredNodeVersion: string | null;
  hasGit: boolean;
  hasGh: boolean;
  hasUtTddCli?: boolean;
  utTddCliMessage?: string;
  hasClaude: boolean;
  hasCodex: boolean;
  repoRoot: string;
  packageRoot?: string;
  tag?: string;
  cleanRepo?: string;
  consumerRuntime?: ConsumerNodeRuntimeReadinessInput;
}): ConsumerReadinessPlan {
  const nodeOk = satisfiesRequiredNode(input.nodeVersion, input.requiredNodeVersion);
  const mode =
    input.hasClaude && input.hasCodex
      ? "hybrid"
      : input.hasClaude
        ? "claude-only"
        : input.hasCodex
          ? "codex-only"
          : "standalone";
  // check 名は評価の意味論と一致させる。bare version の `engines.node` は npm 意味論で
  // 厳密一致なので `node>=x` と表示してはならない。
  const nodeCheckName = input.requiredNodeVersion
    ? `node@${input.requiredNodeVersion}`
    : "node engines.node (missing)";
  // `hasUtTddCli` is an observation only. Readiness requires the consumer sealed runtime.
  const sealedRuntime = validateConsumerReadiness(input.consumerRuntime);
  const checks = [
    {
      name: nodeCheckName,
      ok: nodeOk,
      message: nodeOk
        ? `Node ${input.nodeVersion}`
        : input.requiredNodeVersion
          ? `Install a Node version satisfying ${input.requiredNodeVersion} before setup (observed ${input.nodeVersion ?? "none"})`
          : "package.json engines.node is missing; cannot verify the Node runtime",
    },
    {
      name: "git",
      ok: input.hasGit,
      message: input.hasGit ? "git available" : "Install git before tag-pin updates",
    },
    {
      name: "gh",
      ok: input.hasGh,
      message: input.hasGh
        ? "gh available"
        : "Install gh for GitHub setup; local setup can continue",
    },
    {
      name: "ut-tdd-cli",
      ok: sealedRuntime.ok,
      message: sealedRuntime.ok
        ? "consumer-local sealed Node runtime is available for projected hooks"
        : (input.utTddCliMessage ??
          [
            "Generated Claude/Codex hooks resolve only the consumer-local sealed Node runtime.",
            `Runtime admission: ${sealedRuntime.reason ?? "consumer_runtime_absent"}.`,
            "Source checkouts and TypeScript package paths are not fallback candidates.",
          ].join(" ")),
    },
    {
      name: "runtime-cli",
      ok: true,
      message:
        input.hasClaude || input.hasCodex
          ? `mode=${mode}`
          : "mode=standalone; setup can continue, but judgment gates require human review or a later Claude/Codex login",
    },
  ];
  const packageRoot = input.packageRoot ?? input.repoRoot;
  const tag = input.tag ?? "v0.1.0";
  const cleanRepo = input.cleanRepo ?? DEFAULT_PACK_REPO;
  return {
    ok: nodeOk && input.hasGit && sealedRuntime.ok,
    checks,
    mode,
    workspace: {
      repoRoot: input.repoRoot,
      packageRoot,
      monorepo:
        normalizeDistributionPath(packageRoot) !== normalizeDistributionPath(input.repoRoot),
    },
    ci: {
      workflow: ".github/workflows/harness-check.yml",
      requires: [
        "actions/checkout@v4",
        "actions/setup-node@v4",
        "npm ci --no-audit --no-fund",
        "npm run typecheck",
        "npm test",
      ],
      forkPullRequestSecrets: "not-required",
    },
    rollback: {
      managedPaths: [
        ...COMMON_FILES.map((entry) => normalizeDistributionPath(entry.file.path)),
        ".ut-tdd/state/setup.json",
      ],
      backupRequired: true,
      commands: [
        `git switch ${tag}`,
        "node .ut-tdd/bin/ut-tdd.mjs setup --dry-run",
        "node .ut-tdd/bin/ut-tdd.mjs setup --solo",
      ],
    },
    contracts: {
      semver: "0.x may add capabilities; breaking public contract changes require migration notes",
      tagPin: `github:${cleanRepo}#${tag}`,
      stable: [
        "CLI surface",
        "adapter managed markers",
        ".ut-tdd state schema",
        "project-local .ut-tdd/bin/ut-tdd.mjs wrapper",
        "Claude/Codex adapter hook templates",
        "Claude subagent and slash-command templates",
        "hook event schema",
        "team yaml schema",
      ],
    },
    smokeScenarios: [
      "clean repo -> setup --dry-run -> doctor",
      "brownfield repo -> setup twice -> consumer lines preserved",
      "tag bump -> setup --dry-run -> rollback command available",
      "consumer CI -> harness-check green without repository secrets",
      "monorepo package root -> adapter paths remain repo-root scoped",
    ],
    ...(sealedRuntime ? { consumerRuntime: sealedRuntime } : {}),
  };
}
