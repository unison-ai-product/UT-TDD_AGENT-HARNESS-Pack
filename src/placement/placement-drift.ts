import type { LintResult } from "../lint/lint-result.ts";
import type { PlacementRegistryPort } from "./placement-registry-port.ts";

/** registry とのずれの報告 (L6 placement-guard §3)。fail-close にしない。 */
export interface PlacementDriftFinding {
  kind: "misplaced";
  path: string;
  suggestedPaths: readonly string[];
}

export interface PlacementDriftReport {
  findings: PlacementDriftFinding[];
  registryAvailable: boolean;
}

export function reportPlacementDrift(input: {
  trackedFiles: readonly string[];
  registry: PlacementRegistryPort;
}): PlacementDriftReport {
  const findings: PlacementDriftFinding[] = [];
  let registryAvailable = true;
  for (const path of [...new Set(input.trackedFiles)].sort()) {
    try {
      const c = input.registry.classify(path);
      if (c.status === "unplaced")
        findings.push({ kind: "misplaced", path, suggestedPaths: [...c.suggestedPaths].sort() });
    } catch {
      registryAvailable = false;
    }
  }
  return { findings, registryAvailable };
}

export function checkFilePlacement(input: {
  trackedFiles: readonly string[];
  registry: PlacementRegistryPort;
}): LintResult {
  const report = reportPlacementDrift(input);
  const messages: string[] = [];
  if (!report.registryAvailable) messages.push("file-placement - warning: registry-unavailable");
  for (const f of report.findings) messages.push(`file-placement - warning: misplaced:${f.path}`);
  if (report.findings.length > 0) {
    messages.push(`file-placement - misplaced=${report.findings.length}`);
  } else if (report.registryAvailable) {
    messages.push("file-placement - OK (misplaced=0)");
  }
  return { ok: true, messages };
}
