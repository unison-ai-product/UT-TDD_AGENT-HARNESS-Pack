export interface HookGitSite {
  path: string;
  line: number;
}

// File exemptions are derived from the AST scan (HGIT-007, deriveHookGitFileExemptions);
// no hand-kept list remains. Only reasoned exceptions for confirmed-hook-path files go here.
export interface HookGitFileExemption {
  path: string;
  keepActiveLines: readonly number[];
  offPathSymbols?: readonly string[];
  allowLiteralGit?: boolean;
  reason: string;
  issue: number;
}

export const hookGitReasonedExemptions: ReadonlyArray<{
  path: string;
  reason: string;
  issue: number;
}> = [];

export function isExemptHookGitSite(site: HookGitSite, exemption: HookGitFileExemption): boolean {
  return site.path === exemption.path && !exemption.keepActiveLines.includes(site.line);
}

export function compareHookGitExemptions(
  observations: readonly { site: HookGitSite | null }[],
  exemptions: readonly HookGitFileExemption[],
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
