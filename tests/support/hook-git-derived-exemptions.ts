import { collectHookGitClosure } from "./hook-git-entry-closure.ts";
import type { HookGitFileExemption } from "./hook-git-file-exemptions.ts";
import { type GitFinding, scanFile } from "./hook-git-inventory.ts";

export interface HookGitReasonedExemption {
  path: string;
  reason: string;
  issue: number;
}

export type HookGitBaseline = Record<string, { gitLiterals: number; offPathSymbols: string[] }>;

export interface DerivedHookGitExemptions {
  exemptions: HookGitFileExemption[];
  directGitSites: number;
  baseline: HookGitBaseline;
  findings: GitFinding[];
}

const derivedReason = "走査から導出した hook 実行経路外のファイル (HGIT-007)";
const derivedIssue = 2079;
const cliDispatcherPath = "src/cli.ts";
// Measured by the emitted Pack Stop worker: these must stay observable.
const measuredAdapterPaths = new Set([
  "src/disposition/adapters/git-authoring-provenance.ts",
  "src/disposition/adapters/tracked-target-registry.ts",
]);

function findingKey(finding: GitFinding): string {
  return `${finding.category ?? "binding"}:${finding.symbol}`;
}

/**
 * HGIT-007: derive the off-path file exemptions from the AST scan instead of a
 * hand-kept list. Files on the confirmed hook path (entry files other than the
 * CLI dispatcher, the measured adapters) are never derived. A file that also
 * imports the runner stays derivable (mixed file): its other launches are
 * watched by the runtime shim and the recorded site count.
 */
export function deriveHookGitFileExemptions(
  root: string,
  entries: readonly string[],
  sources?: ReadonlyMap<string, string>,
  reasoned: readonly HookGitReasonedExemption[] = [],
): DerivedHookGitExemptions {
  const { files } = collectHookGitClosure(root, entries, sources);
  const byPath = new Map<string, GitFinding[]>();
  const confirmed = new Set<string>();
  for (const [path, file] of files) {
    const { findings } = scanFile(path, file);
    if (findings.length) byPath.set(path, findings);
    if (measuredAdapterPaths.has(path) || (entries.includes(path) && path !== cliDispatcherPath)) {
      confirmed.add(path);
    }
  }
  const exemptionFor = (path: string, reason: string, issue: number): HookGitFileExemption => {
    const findings = byPath.get(path) ?? [];
    return {
      path,
      keepActiveLines: [],
      allowLiteralGit: findings.some(({ category }) => category === "git"),
      offPathSymbols: findings.filter(({ category }) => category !== "git").map(findingKey),
      reason,
      issue,
    };
  };
  const findings: GitFinding[] = [];
  const exemptions: HookGitFileExemption[] = [];
  const baseline: HookGitBaseline = {};
  for (const [path, fileFindings] of [...byPath].sort(([a], [b]) => a.localeCompare(b))) {
    if (confirmed.has(path)) continue;
    const exemption = exemptionFor(path, derivedReason, derivedIssue);
    exemptions.push(exemption);
    baseline[path] = {
      gitLiterals: fileFindings.filter(({ category }) => category === "git").length,
      offPathSymbols: [...(exemption.offPathSymbols ?? [])].sort(),
    };
  }
  for (const row of reasoned) {
    if (measuredAdapterPaths.has(row.path) || entries.includes(row.path)) {
      // HGIT-007 4(a)/6: entries and the measured adapters are rejected outright.
      findings.push({
        path: row.path,
        line: 1,
        symbol: "git",
        reason: "forbidden reasoned exemption on a confirmed hook-path file",
      });
      continue;
    }
    const valid = row.reason.trim() !== "" && Number.isInteger(row.issue) && row.issue > 0;
    if (
      !valid ||
      !confirmed.has(row.path) ||
      measuredAdapterPaths.has(row.path) ||
      !byPath.has(row.path)
    ) {
      findings.push({ path: row.path, line: 1, symbol: "git", reason: "stale reasoned exemption" });
      continue;
    }
    exemptions.push(exemptionFor(row.path, row.reason, row.issue));
  }
  if (byPath.size === 0) {
    findings.push({
      path: entries[0] ?? "",
      line: 1,
      symbol: "git",
      reason: "empty hook Git scan",
    });
  }
  const directGitSites = exemptions.reduce(
    (sum, { path }) =>
      sum + (byPath.get(path) ?? []).filter(({ category }) => category === "git").length,
    0,
  );
  return { exemptions, directGitSites, baseline, findings };
}

/**
 * HGIT-007 (P2): compare the derived result with the recorded per-file baseline.
 * Any added, removed or changed file is a finding, so offsetting swaps and new
 * non-Git findings (e.g. a variable-held "git" executable) cannot pass silently.
 */
export function compareHookGitBaseline(
  derived: DerivedHookGitExemptions,
  recorded: HookGitBaseline,
): GitFinding[] {
  const findings: GitFinding[] = [];
  const paths = new Set([...Object.keys(derived.baseline), ...Object.keys(recorded)]);
  for (const path of [...paths].sort()) {
    const now = JSON.stringify(derived.baseline[path] ?? null);
    const then = JSON.stringify(recorded[path] ?? null);
    if (now !== then) {
      findings.push({
        path,
        line: 1,
        symbol: "baseline",
        reason: `derived off-path launches differ from the recorded baseline: ${now} vs ${then}`,
      });
    }
  }
  return findings;
}
