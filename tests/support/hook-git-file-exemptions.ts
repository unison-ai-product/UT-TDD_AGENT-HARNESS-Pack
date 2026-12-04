export interface HookGitSite {
  path: string;
  line: number;
}

export interface HookGitFileExemption {
  path: string;
  keepActiveLines: readonly number[];
  offPathSymbols?: readonly string[];
  allowLiteralGit?: boolean;
  reason: string;
  issue: number;
}

const reason = "HGIT-006 の shim の記録に現れない、hook の実行経路の外";
const issue = 2079;
// A mixed file keeps its observed calls active even while its other direct Git calls are exempt.
const outsideHookPaths: ReadonlyArray<[string, readonly number[]]> = [
  ["src/audit/branches.ts", []],
  ["src/cli.ts", []],
  ["src/cli/distribution-privacy.ts", []],
  ["src/cli/distribution.ts", []],
  ["src/cli/reap.ts", []],
  ["src/feedback/baseline-conflict.ts", []],
  ["src/feedback/baseline-preview.ts", []],
  ["src/feedback/repository-root.ts", []],
  ["src/feedback/review-merge-gate.ts", []],
  ["src/feedback/review-verdict-custody.ts", []],
  ["src/gate/pair-retirement.ts", []],
  ["src/git/default-branch.ts", []],
  ["src/github/change-lane.ts", []],
  ["src/github/git-diff.ts", []],
  ["src/github/guard-commit-range.ts", []],
  ["src/lint/autofix-io.ts", []],
  ["src/lint/bounded-git.ts", []],
  ["src/lint/branch-kind.ts", []],
  ["src/lint/bun-final-retirement.ts", []],
  ["src/lint/bun-permanent-ban.ts", []],
  ["src/lint/change-impact.ts", []],
  ["src/lint/memory-sync.ts", []],
  ["src/lint/privacy-scan-inputs.ts", []],
  ["src/lint/runtime-portability.ts", []],
  ["src/lint/tracked-canonical.ts", []],
  ["src/memory/service.ts", []],
  ["src/runtime/node-bootstrap.ts", []],
  ["src/runtime/worktree-topology-collector.ts", []],
  ["src/setup/consumer-worktree-runtime.ts", []],
  ["src/setup/pack-c2-manifest.ts", []],
  ["src/setup/project-identity-bootstrap.ts", []],
  ["src/setup/release-artifact-resolver.ts", []],
];

// Existing child-process references other than the hook Git launches.
// The shim still rejects Git launched by any of these files.
const nonGitFindingsByFile: Record<string, readonly string[]> = {
  "src/audit/branches.ts": ["binding:node:child_process"],
  "src/cli.ts": [
    "binding:node:child_process",
    "binding:spawn",
    "nonliteral:execFileSync:unresolved",
    "nonliteral:spawnSync:unresolved",
    "shell:spawn:unresolved",
  ],
  "src/cli/delegation.ts": [
    "binding:node:child_process",
    "binding:spawnSync",
    "binding:spawnSync",
    "nonliteral:spawnSync:unresolved",
  ],
  "src/cli/distribution-privacy.ts": ["binding:node:child_process"],
  "src/cli/distribution.ts": [
    "binding:node:child_process",
    "nonliteral:spawnSync:unresolved",
    "nonliteral:spawnSync:unresolved",
  ],
  "src/cli/reap.ts": ["binding:node:child_process"],
  "src/cli/review-live.ts": [
    "binding:node:child_process",
    "nonliteral:spawnSync:unresolved",
    "nonliteral:spawnSync:unresolved",
  ],
  "src/doctor/claude-path-probe.ts": [
    "binding:node:child_process",
    "nonliteral:spawnSync:unresolved",
    "nonliteral:spawnSync:unresolved",
  ],
  "src/feedback/baseline-conflict.ts": ["binding:node:child_process"],
  "src/feedback/baseline-preview.ts": ["binding:node:child_process"],
  "src/feedback/post-merge-backstop.ts": [
    "binding:execFileSync",
    "binding:execFileSync",
    "binding:execFileSync",
    "binding:execFileSync",
    "binding:execFileSync",
    "binding:execFileSync",
    "binding:node:child_process",
  ],
  "src/feedback/repository-root.ts": ["binding:node:child_process"],
  "src/feedback/review-merge-gate.ts": ["binding:node:child_process"],
  "src/feedback/review-merge-github.ts": [
    "binding:execFileSync",
    "binding:execFileSync",
    "binding:execFileSync",
    "binding:execFileSync",
    "binding:node:child_process",
  ],
  "src/feedback/review-verdict-custody.ts": ["binding:node:child_process"],
  "src/gate/pair-retirement.ts": ["binding:node:child_process"],
  "src/git/default-branch.ts": ["binding:node:child_process"],
  "src/github/change-lane.ts": ["binding:node:child_process"],
  "src/github/git-diff.ts": ["binding:node:child_process"],
  "src/github/guard-commit-range.ts": ["binding:node:child_process"],
  "src/lint/autofix-io.ts": ["binding:node:child_process", "nonliteral:spawnSync:unresolved"],
  "src/lint/bounded-git.ts": ["binding:node:child_process"],
  "src/lint/branch-kind.ts": ["binding:node:child_process"],
  "src/lint/bun-final-retirement.ts": ["binding:node:child_process"],
  "src/lint/bun-permanent-ban.ts": ["binding:node:child_process"],
  "src/lint/change-impact.ts": ["binding:node:child_process"],
  "src/lint/memory-sync.ts": ["binding:node:child_process"],
  "src/lint/privacy-scan-inputs.ts": ["binding:node:child_process"],
  "src/lint/runtime-portability.ts": ["binding:node:child_process"],
  "src/lint/tracked-canonical.ts": ["binding:node:child_process"],
  "src/lint/verification-profile.ts": [
    "binding:node:child_process",
    "nonliteral:spawnSync:unresolved",
    "nonliteral:spawnSync:unresolved",
  ],
  "src/memory/service.ts": ["binding:node:child_process"],
  "src/runtime/adapter.ts": [
    "binding:node:child_process",
    "nonliteral:execFileSync:unresolved",
    "nonliteral:spawnSync:unresolved",
  ],
  "src/runtime/node-bootstrap.ts": [
    "binding:node:child_process",
    "nonliteral:execFileSync:unresolved",
    "nonliteral:execFileSync:unresolved",
  ],
  "src/runtime/process-port.ts": ["binding:node:child_process", "shell:spawnSync:powershell.exe"],
  "src/runtime/windows-hide.ts": ["binding:childProcess", "binding:node:child_process"],
  "src/runtime/worktree-topology-collector.ts": ["binding:node:child_process"],
  "src/setup/consumer-worktree-runtime.ts": ["binding:node:child_process"],
  "src/setup/pack-c2-manifest.ts": ["binding:node:child_process"],
  "src/setup/project-identity-bootstrap.ts": ["binding:node:child_process"],
  "src/setup/release-artifact-resolver.ts": ["binding:node:child_process"],
  "src/setup/update-check.ts": ["binding:node:child_process", "nonliteral:spawnSync:unresolved"],
  "src/state-db/stop-refresh.ts": ["binding:node:child_process", "nonliteral:spawn:unresolved"],
};

const literalGitFiles = new Set(outsideHookPaths.map(([path]) => path));
export const hookGitFileExemptions: readonly HookGitFileExemption[] = [
  ...new Set([...literalGitFiles, ...Object.keys(nonGitFindingsByFile)]),
].map((path) => ({
  path,
  keepActiveLines: [],
  allowLiteralGit: literalGitFiles.has(path),
  offPathSymbols: nonGitFindingsByFile[path],
  reason,
  issue,
}));

export function isExemptHookGitSite(site: HookGitSite, exemption: HookGitFileExemption): boolean {
  return site.path === exemption.path && !exemption.keepActiveLines.includes(site.line);
}

export function compareHookGitExemptions(
  observations: readonly { site: HookGitSite | null }[],
  exemptions: readonly HookGitFileExemption[] = hookGitFileExemptions,
): Array<{ site: HookGitSite | null; reason: string }> {
  const findings: Array<{ site: HookGitSite | null; reason: string }> = [];
  for (const { site } of observations) {
    if (!site) {
      findings.push({ site, reason: "Git shim invocation has no attributed source site" });
      continue;
    }
    const exemption = exemptions.find((entry) => isExemptHookGitSite(site, entry));
    if (exemption) {
      findings.push({
        site,
        reason: `Git shim observed a file-exempt launch (issue #${exemption.issue})`,
      });
    }
  }
  return findings;
}
