import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateRightArmStaticGate } from "../src/gate/right-arm-static.ts";
import { evaluateStaticGate } from "../src/gate/static.ts";
import { loadG8IntegrationWorkflowInput } from "../src/lint/g8-integration-workflow.ts";
import { loadG9SystemWorkflowInput } from "../src/lint/g9-system-workflow.ts";
import { loadG10UxWorkflowInput } from "../src/lint/g10-ux-workflow.ts";
import {
  canLoadRightLungDocGovernanceInput,
  loadRightLungDocGovernanceInput,
} from "../src/lint/right-lung-doc-governance.ts";
import { VMODEL_CONTRACT_SCHEMA_V1 } from "../src/vmodel-contract/application/contract-compiler.ts";
import { createHMoveStaticRouteFixture } from "./support/hmove-static-route-fixture.ts";

function workflowEvidencePaths(
  manifests: Array<{
    commands: Array<{ evidence_path: string }>;
    coverage: Array<{ evidence_paths: string[] }>;
  }>,
): string[] {
  return [
    ...new Set(
      manifests.flatMap((manifest) => [
        ...manifest.commands.map((command) => command.evidence_path),
        ...manifest.coverage.flatMap((coverage) => coverage.evidence_paths),
      ]),
    ),
  ];
}

function mandatoryCoverageMissingPath(
  gate: "G8" | "G9" | "G10",
  manifests: unknown[],
  repoRoot: string,
): { path: string; message: string } | undefined {
  for (const item of manifests) {
    if (!item || typeof item !== "object") continue;
    const manifest = item as Record<string, unknown>;
    const mandatoryField =
      gate === "G8" ? "mandatory_it_ids" : gate === "G9" ? "mandatory_st_ids" : "mandatory_uxv_ids";
    const idField = gate === "G8" ? "it_id" : gate === "G9" ? "st_id" : "uxv_id";
    const mandatoryIds = manifest[mandatoryField];
    const coverage = manifest.coverage;
    if (!Array.isArray(mandatoryIds) || !Array.isArray(coverage)) continue;
    for (const entry of coverage) {
      if (!entry || typeof entry !== "object") continue;
      const row = entry as Record<string, unknown>;
      const id = row[idField];
      const paths = row.evidence_paths;
      if (typeof id !== "string" || !mandatoryIds.includes(id) || !Array.isArray(paths)) continue;
      for (const path of paths) {
        if (typeof path === "string" && existsSync(resolve(repoRoot, path))) {
          return { path, message: `coverage ${id} path missing: ${path}` };
        }
      }
    }
  }
  return undefined;
}

describe("#2848 H_move static callpoint integration", () => {
  const repoRoot = process.cwd();

  it.each([
    ["G8", () => workflowEvidencePaths(loadG8IntegrationWorkflowInput(repoRoot).evidenceManifests)],
    ["G9", () => workflowEvidencePaths(loadG9SystemWorkflowInput(repoRoot).evidenceManifests)],
    ["G10", () => workflowEvidencePaths(loadG10UxWorkflowInput(repoRoot).evidenceManifests)],
  ] as const)("evaluateStaticGate %s uses its verified H_move path resolver", (gate, getPaths) => {
    const evidencePaths = getPaths();
    const manifests =
      gate === "G8"
        ? loadG8IntegrationWorkflowInput(repoRoot).evidenceManifests
        : gate === "G9"
          ? loadG9SystemWorkflowInput(repoRoot).evidenceManifests
          : loadG10UxWorkflowInput(repoRoot).evidenceManifests;
    const omitted = mandatoryCoverageMissingPath(gate, manifests, repoRoot);
    expect(omitted, `${gate} needs an existing mandatory coverage evidence path`).toBeDefined();
    const fixture = createHMoveStaticRouteFixture({
      repoRoot,
      evidencePaths,
      missingEvidencePath: omitted?.path,
    });
    try {
      const result = evaluateStaticGate({
        gate,
        repoRoot,
        hMoveCheck: fixture.hMoveCheck,
        hMoveContext: fixture.hMoveContext,
      });
      const messages = result.messages.join("\n");
      expect(messages).toContain(`H-MOVE-ROUTE-${gate}`);
      expect(messages).toContain(omitted?.message);
    } finally {
      fixture.cleanup();
    }
  });

  it.each([
    ["G8", () => workflowEvidencePaths(loadG8IntegrationWorkflowInput(repoRoot).evidenceManifests)],
    ["G9", () => workflowEvidencePaths(loadG9SystemWorkflowInput(repoRoot).evidenceManifests)],
    ["G10", () => workflowEvidencePaths(loadG10UxWorkflowInput(repoRoot).evidenceManifests)],
  ] as const)("evaluateStaticGate %s passes with all H_move destinations present", (gate, getPaths) => {
    const fixture = createHMoveStaticRouteFixture({ repoRoot, evidencePaths: getPaths() });
    try {
      const result = evaluateStaticGate({
        gate,
        repoRoot,
        hMoveCheck: fixture.hMoveCheck,
        hMoveContext: fixture.hMoveContext,
      });
      expect(result.passed, result.messages.join("\n")).toBe(true);
      expect(result.messages.join("\n")).toContain(`H-MOVE-ROUTE-${gate}`);
    } finally {
      fixture.cleanup();
    }
  });

  it("observes the right-arm loader callpoint with only the verified five-field input", () => {
    const fixture = createHMoveStaticRouteFixture({
      repoRoot,
      contractSource: Buffer.from(
        `schema_version: ${VMODEL_CONTRACT_SCHEMA_V1}\ngovernance_artifact: docs/route-contract-reference.md\n`,
        "utf8",
      ),
    });
    try {
      expect(() => evaluateRightArmStaticGate("G8", repoRoot, fixture.hMoveCheck)).toThrow(
        /layer/i,
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("observes matching canLoad/load right-lung contract selection", () => {
    const fixture = createHMoveStaticRouteFixture({
      repoRoot,
      contractSource: Buffer.from(
        `schema_version: ${VMODEL_CONTRACT_SCHEMA_V1}\ngovernance_artifact: docs/route-contract-reference.md\n`,
        "utf8",
      ),
    });
    try {
      expect(canLoadRightLungDocGovernanceInput(repoRoot, fixture.hMoveCheck)).toBe(false);
      expect(() => loadRightLungDocGovernanceInput(repoRoot, fixture.hMoveCheck)).toThrow(/layer/i);
    } finally {
      fixture.cleanup();
    }
  });

  it("rejects either side of the five-plus-three H_move input pair when the other is absent", () => {
    const fixture = createHMoveStaticRouteFixture({ repoRoot });
    try {
      const missingContext = evaluateStaticGate({
        gate: "G8",
        repoRoot,
        hMoveCheck: fixture.hMoveCheck,
      });
      const missingCheck = evaluateStaticGate({
        gate: "G8",
        repoRoot,
        hMoveContext: fixture.hMoveContext,
      });
      expect(missingContext.messages.join("\n")).toContain("must be provided together");
      expect(missingCheck.messages.join("\n")).toContain("must be provided together");
    } finally {
      fixture.cleanup();
    }
  });
});
