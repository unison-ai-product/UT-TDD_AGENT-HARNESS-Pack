import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { parseIssueUrl } from "../shared/issue-ref.ts";
import type {
  CompiledLegacyObligation,
  CompiledVerificationObligation,
} from "../vmodel-contract/application/contract-compiler.ts";

type JsonRecord = Record<string, unknown>;
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function stringValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function retainedG11Obligation(
  legacy: CompiledLegacyObligation,
  pairLayers: readonly string[],
): CompiledVerificationObligation {
  return {
    ruleId: "legacy:G11",
    issueUrl: legacy.issueUrl,
    layer: legacy.sourceLayer,
    gate: legacy.sourceGate,
    pairLayers: [...pairLayers],
    requiredArtifacts: legacy.requiredArtifacts,
    evidenceFamilies: legacy.evidenceFamilies,
    approvalRole: legacy.approvalRole,
    governanceArtifact: legacy.governanceArtifact,
    caseIdPrefix: legacy.caseIdPrefix,
    evidenceManifest: legacy.evidenceManifest,
  };
}
export function resolveRepoFile(repoRoot: string, path: unknown): string | null {
  const value = stringValue(path);
  if (!value || value.includes("\\") || isAbsolute(value)) return null;
  const absolutePath = resolve(repoRoot, value);
  const rel = relative(repoRoot, absolutePath);
  if (!rel || rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`))
    return null;
  return absolutePath;
}

interface ReadArtifactObjectInput {
  repoRoot: string;
  manifestPath: string;
  artifacts: JsonRecord;
  key: string;
  violations: string[];
}

function readArtifactObject({
  repoRoot,
  manifestPath,
  artifacts,
  key,
  violations,
}: ReadArtifactObjectInput): JsonRecord | null {
  const absolutePath = resolveRepoFile(repoRoot, artifacts[key]);
  if (!absolutePath || !existsSync(absolutePath)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(absolutePath, "utf8"));
    if (isRecord(parsed)) return parsed;
  } catch {
    // Report the same closed artifact-shape diagnostic for unreadable and non-object JSON.
  }
  violations.push(`${manifestPath}: invalid artifact ${key}: JSON object required`);
  return null;
}

export function validateG11Artifacts({
  repoRoot,
  manifestPath,
  artifacts,
  requirementIds,
  violations,
}: {
  repoRoot: string;
  manifestPath: string;
  artifacts: JsonRecord;
  requirementIds: ReadonlySet<string>;
  violations: string[];
}): void {
  const traceReview = readArtifactObject({
    repoRoot,
    manifestPath,
    key: "end_to_end_trace_review",
    artifacts,
    violations,
  });
  if (requirementIds.size === 0) {
    violations.push("no requirement ids defined in DOC-L3-FUNCTIONAL");
  }
  if (traceReview) {
    const entries = Array.isArray(traceReview.requirements) ? traceReview.requirements : [];
    const seen = new Set<string>();
    for (const entry of entries) {
      if (!isRecord(entry)) {
        violations.push(`${manifestPath}: invalid trace review requirement entry`);
        continue;
      }
      const requirementId = entry.requirement_id;
      if (typeof requirementId !== "string" || !requirementId) {
        violations.push(`${manifestPath}: invalid trace review requirement_id`);
        continue;
      }
      const keys = Object.keys(entry);
      if (
        keys.length !== 2 ||
        !Object.hasOwn(entry, "requirement_id") ||
        !Object.hasOwn(entry, "status")
      ) {
        violations.push(`${manifestPath}: invalid trace review requirement ${requirementId}`);
      }
      if (!requirementIds.has(requirementId)) {
        violations.push(
          `${manifestPath}: trace review references undefined requirement ${requirementId}`,
        );
      }
      if (seen.has(requirementId)) {
        violations.push(`${manifestPath}: duplicate trace requirement ${requirementId}`);
      }
      seen.add(requirementId);
      const status = entry.status;
      if (status !== "traced" && status !== "blocked") {
        violations.push(
          `${manifestPath}: invalid trace status ${requirementId}: ${String(status)}`,
        );
      } else if (status === "blocked") {
        violations.push(`${manifestPath}: blocked requirement ${requirementId}`);
      }
    }
    for (const requirementId of requirementIds) {
      if (!seen.has(requirementId)) {
        violations.push(`${manifestPath}: untraced requirement ${requirementId}`);
      }
    }
  }

  const decision = readArtifactObject({
    repoRoot,
    manifestPath,
    key: "po_uat_decision",
    artifacts,
    violations,
  });
  if (!decision) return;
  if (decision.decision !== "accept" && decision.decision !== "reject") {
    violations.push(
      `${manifestPath}: invalid po_uat_decision.decision ${String(decision.decision)}`,
    );
  } else if (decision.decision === "reject") {
    violations.push(`${manifestPath}: po_uat_decision.decision is reject`);
  }
  if (typeof decision.decided_by_role !== "string" || !decision.decided_by_role.trim()) {
    violations.push(`${manifestPath}: po_uat_decision.decided_by_role is required`);
  }
  if (typeof decision.revision !== "string" || !/^[0-9a-f]{40}$/i.test(decision.revision)) {
    violations.push(`${manifestPath}: invalid po_uat_decision.revision`);
  }
}

interface CheckG12ArtifactsInput {
  repoRoot: string;
  manifestPath: string;
  artifacts: JsonRecord;
  violations: string[];
}

export function checkG12Artifacts({
  repoRoot,
  manifestPath,
  artifacts,
  violations,
}: CheckG12ArtifactsInput): void {
  const deployReceipt = readArtifactObject({
    repoRoot,
    manifestPath,
    artifacts,
    key: "deploy_receipt",
    violations,
  });
  if (deployReceipt) {
    if (
      typeof deployReceipt.revision !== "string" ||
      !/^[0-9a-fA-F]{40}$/.test(deployReceipt.revision)
    ) {
      violations.push(`${manifestPath}: invalid deploy_receipt.revision`);
    }
    if (!stringValue(deployReceipt.environment)) {
      violations.push(`${manifestPath}: deploy_receipt.environment is required`);
    }
  }
  const rollbackReadiness = readArtifactObject({
    repoRoot,
    manifestPath,
    artifacts,
    key: "rollback_readiness",
    violations,
  });
  if (rollbackReadiness) {
    if (!stringValue(rollbackReadiness.rollback_command)) {
      violations.push(`${manifestPath}: rollback_readiness.rollback_command is required`);
    }
    const verifiedAt = stringValue(rollbackReadiness.verified_at);
    const hasTimezone =
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(
        verifiedAt,
      );
    if (!hasTimezone || !Number.isFinite(Date.parse(verifiedAt))) {
      violations.push(`${manifestPath}: invalid rollback_readiness.verified_at`);
    }
  }
}

export function checkG13Artifacts({
  repoRoot,
  manifestPath,
  artifacts,
  violations,
}: CheckG12ArtifactsInput): void {
  const observation = readArtifactObject({
    repoRoot,
    manifestPath,
    artifacts,
    key: "sli_slo_observation",
    violations,
  });
  if (observation) {
    const parseTimestamp = (value: unknown): number | null => {
      const timestamp = stringValue(value);
      if (
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(
          timestamp,
        )
      ) {
        return null;
      }
      const parsed = Date.parse(timestamp);
      return Number.isFinite(parsed) ? parsed : null;
    };
    const windowStart = parseTimestamp(observation.window_start);
    const windowEnd = parseTimestamp(observation.window_end);
    if (windowStart === null) {
      violations.push(`${manifestPath}: invalid sli_slo_observation.window_start`);
    }
    if (windowEnd === null) {
      violations.push(`${manifestPath}: invalid sli_slo_observation.window_end`);
    } else if (windowStart !== null && windowEnd <= windowStart) {
      violations.push(`${manifestPath}: sli_slo_observation window is not closed`);
    }
    if (!Array.isArray(observation.slos) || observation.slos.length === 0) {
      violations.push(`${manifestPath}: sli_slo_observation.slos is required`);
    } else {
      const seenSloIds = new Set<string>();
      for (const [index, entry] of observation.slos.entries()) {
        if (!isRecord(entry)) {
          violations.push(`${manifestPath}: invalid sli_slo_observation.slo`);
          continue;
        }
        const sloId = stringValue(entry.slo_id);
        if (!sloId) {
          violations.push(`${manifestPath}: sli_slo_observation.slos[${index}].slo_id is required`);
        } else if (seenSloIds.has(sloId)) {
          violations.push(`${manifestPath}: duplicate slo ${sloId}`);
        }
        seenSloIds.add(sloId);
        if (
          !(typeof entry.target === "string" && entry.target.trim()) &&
          !(typeof entry.target === "number" && Number.isFinite(entry.target))
        ) {
          violations.push(
            `${manifestPath}: sli_slo_observation.slos[${sloId || "<empty>"}].target is required`,
          );
        }
        const observed = entry.observed;
        if (
          (typeof observed !== "string" && typeof observed !== "number") ||
          (typeof observed === "string" && !observed.trim()) ||
          (typeof observed === "number" && !Number.isFinite(observed))
        ) {
          violations.push(
            `${manifestPath}: sli_slo_observation.slos[${sloId || "<empty>"}].observed is required`,
          );
        }
      }
    }
  }

  const rollbackDecision = readArtifactObject({
    repoRoot,
    manifestPath,
    artifacts,
    key: "rollback_decision",
    violations,
  });
  if (
    rollbackDecision &&
    rollbackDecision.decision !== "keep" &&
    rollbackDecision.decision !== "rollback"
  ) {
    violations.push(
      `${manifestPath}: invalid rollback_decision.decision ${String(rollbackDecision.decision)}`,
    );
  }
}

export function checkG14Artifacts({
  repoRoot,
  manifestPath,
  artifacts,
  violations,
}: CheckG12ArtifactsInput): void {
  const feedback = readArtifactObject({
    repoRoot,
    manifestPath,
    artifacts,
    key: "improvement_feedback",
    violations,
  });
  if (!feedback) return;
  const noImprovement = feedback.no_improvement;
  if (noImprovement !== undefined && typeof noImprovement !== "boolean") {
    violations.push(`${manifestPath}: improvement_feedback.no_improvement must be boolean`);
  }
  if (!Array.isArray(feedback.items)) {
    violations.push(`${manifestPath}: improvement_feedback.items is required`);
    return;
  }
  if (feedback.items.length === 0) {
    if (noImprovement !== true)
      violations.push(`${manifestPath}: improvement_feedback.items is required`);
    return;
  }
  if (noImprovement === true) {
    violations.push(`${manifestPath}: improvement_feedback declares no_improvement with items`);
  }
  for (const [index, item] of feedback.items.entries()) {
    if (!isRecord(item)) {
      violations.push(`${manifestPath}: improvement_feedback.items[${index}].summary is required`);
      continue;
    }
    if (!stringValue(item.summary)) {
      violations.push(`${manifestPath}: improvement_feedback.items[${index}].summary is required`);
    }
    const routedTo = typeof item.routed_to === "string" ? item.routed_to : "";
    if (!routedTo.trim()) {
      violations.push(
        `${manifestPath}: improvement_feedback.items[${index}].routed_to is required`,
      );
      continue;
    }
    if (!parseIssueUrl(routedTo)) {
      violations.push(
        `${manifestPath}: improvement_feedback.items[${index}] routed_to ${routedTo} is not an Issue URL`,
      );
    }
  }
}

/**
 * G9 の必須見出しのうち、文書に無いものを違反の文にする。題名の工程名は「システムテスト」が正で、
 * canary.16 までの雛形で書いた consumer 文書の「総合テスト」も同じ見出しとして受ける。
 */
export function missingG9Headings(content: string, headings: readonly string[]): string[] {
  return headings
    .filter(
      (heading) =>
        !content.includes(heading) &&
        !content.includes(heading.replace("システムテスト設計書", "総合テスト設計書")),
    )
    .map((heading) => `missing section ${heading}`);
}
