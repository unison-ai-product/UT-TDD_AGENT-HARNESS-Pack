import { checkReviewDispatchOrphans } from "../feedback/review-dispatch-orphan.ts";
import { acceptanceHumanStepLintResult } from "../lint/acceptance-human-step.ts";
import { checkAdvisoryGateAging } from "../lint/advisory-strict-gate-aging.ts";
import { checkCodeSize } from "../lint/code-size-inputs.ts";
import { checkDependencyRegistry } from "../lint/dependency-registry-inputs.ts";
import { checkDesignDocOwnerRepo } from "../lint/design-doc-owner-inputs.ts";
import { checkDocSplit } from "../lint/doc-split-inputs.ts";
import { checkErasableSyntax } from "../lint/erasable-syntax.ts";
import { checkImportSpecifiers } from "../lint/import-specifier.ts";
import type { LintResult } from "../lint/lint-result.ts";
import { checkRaciTableRepo } from "../lint/raci-table-inputs.ts";
import { checkSchemaInventory } from "../lint/schema-inventory-inputs.ts";
import { checkTestRepositoryIsolation } from "./analyze-test-repository-isolation.ts";
import { checkClaudeVersionFloor } from "./claude-version-floor-check.ts";
import {
  checkAgentContractDetection,
  checkDbProjectionCoverage,
  checkDbProjectionIngestion,
  checkDesignDetection,
  checkDesignDocCrossIntegrity,
  checkTypedSpecLedgerBodySync,
  checkTypedSpecOwnedArtifactDispersal,
  checkTypedSpecPhaseLayerAlignment,
  checkTypedSpecTraceClosure,
} from "./db-projection.ts";
import { checkDependencyDrift, checkRegressionExpansion } from "./dependency-regression.ts";
import {
  checkDocConsistency,
  checkEntityCoverage,
  checkFrRegistryAudit,
  checkResourceKernelFixtureManifest,
  checkResourceKernelPairMapping,
} from "./doc-registry.ts";
import { checkFilePlacementForRepo } from "./file-placement.ts";
import {
  checkAssetDrift,
  checkBranchKind,
  checkChangeImpact,
  checkChangeSetIntegrity,
  checkDescentObligation,
  checkModuleDrift,
  checkSkillAssignment,
  checkVerificationProfile,
} from "./lint-gates.ts";
import { checkPairFreeze, checkPropagation, checkTestDesignNaming } from "./plan-governance.ts";
import {
  checkCycleP4Verification,
  checkDbCurrency,
  checkDriveModelPassage,
  checkFeedbackLog,
  checkFrRoadmapCoverage,
  checkGateRunCoverage,
  checkL6Completion,
  checkL6FrCoverage,
  checkL7Completion,
  checkL8DiscrepancyGateDoctor,
  checkL14CloseAudit,
  checkLayerRegistryDoctor,
  checkPlaceholderDeps,
  checkRuleAutomationClosure,
  checkScreenImplPairFreeze,
  checkSubDocCatalogDrift,
  checkSubDocSchemaIntegrity,
  checkSubDocSectionStructure,
  checkTelemetryClosure,
  checkTraceGate,
} from "./process-quality.ts";
import {
  checkForwardFreezeContractsResult,
  checkRefactorQaReleaseContractsResult,
  checkRoadmap,
  checkVerificationGroupsResult,
} from "./roadmap-verification.ts";
import {
  checkCodingRules,
  checkDddTddRules,
  checkDesignLanguage,
  checkGateConfirm,
  checkGateIdFormat,
  checkModelIdDocDrift,
  checkReadability,
  checkRuleDrift,
  checkRuntimePortability,
  checkRuntimeReadability,
  checkSecretScan,
} from "./rule-quality.ts";
import type { DoctorCheckDefinition, DoctorOptions } from "./runner.ts";
import { checkHandoverProse, type DoctorDeps } from "./runtime-state.ts";
import { checkRuntimeStateLocation } from "./runtime-state-location.ts";
import {
  checkCodexHookAdapter,
  checkCodexWrapperParity,
  checkGitHooksPath,
  checkGithubCiPolicy,
  checkProjectHooks,
} from "./runtime-surface.ts";
import {
  checkImplPlanTrace,
  checkMemorySync,
  checkOracleTestTrace,
  checkTrackedCanonical,
} from "./source-trace.ts";
import { checkConsumerToolchain, checkToolchainPin } from "./toolchain.ts";
import { checkWindowsHide } from "./windows-hide.ts";
import {
  checkFrontendDesignCoverage,
  checkG8IntegrationWorkflow,
  checkG9SystemWorkflow,
  checkG10UxWorkflow,
  checkImprovementBacklog,
  checkLintWiring,
  checkProposalDocumentCoverage,
  checkRightLungDocGovernance,
} from "./workflow-quality.ts";

const fullProfile = ["full"] as const;
const fullAndToolchainProfiles = ["full", "toolchain"] as const;

export interface DoctorCheckDefinitionGroup {
  id: string;
  definitions: DoctorCheckDefinition[];
}

interface DoctorCheckDefinitionGroupState {
  dependencyDriftResult: ReturnType<typeof checkDependencyDrift>["result"] | null;
}

function full(
  id: string,
  run: () => LintResult,
  requires?: readonly string[],
): DoctorCheckDefinition {
  return { id, profiles: fullProfile, ...(requires ? { requires } : {}), run };
}

function fullAndToolchain(id: string, run: () => LintResult): DoctorCheckDefinition {
  return { id, profiles: fullAndToolchainProfiles, run };
}

function dependencyAndDbGroup(
  deps: DoctorDeps,
  options: DoctorOptions,
  state: DoctorCheckDefinitionGroupState,
): DoctorCheckDefinitionGroup {
  return {
    id: "dependency-and-db",
    definitions: [
      full("dependency-drift", () => {
        const result = checkDependencyDrift(deps.repoRoot);
        state.dependencyDriftResult = result.result;
        return result;
      }),
      full(
        "regression-expansion",
        () => checkRegressionExpansion(deps.repoRoot, state.dependencyDriftResult),
        ["dependency-drift"],
      ),
      full("db-projection-coverage", () => checkDbProjectionCoverage(deps.repoRoot)),
      full("db-projection-ingestion", () => checkDbProjectionIngestion(deps.repoRoot, options)),
      full("design-detection", () => checkDesignDetection(deps.repoRoot)),
      full("design-doc-cross-integrity", () => checkDesignDocCrossIntegrity(deps.repoRoot)),
      full("typed-spec-trace-closure", () => checkTypedSpecTraceClosure(deps.repoRoot)),
      full("typed-spec-ledger-body-sync", () => checkTypedSpecLedgerBodySync(deps.repoRoot)),
      full("typed-spec-owned-artifact-dispersal", () =>
        checkTypedSpecOwnedArtifactDispersal(deps.repoRoot),
      ),
      full("typed-spec-phase-layer-alignment", () =>
        checkTypedSpecPhaseLayerAlignment(deps.repoRoot),
      ),
      full("agent-contract-detection", () => checkAgentContractDetection(deps.repoRoot)),
      full("doc-consistency", () => checkDocConsistency(deps.repoRoot)),
      full("entity-coverage", () => checkEntityCoverage(deps.repoRoot)),
      full("fr-registry-audit", () => checkFrRegistryAudit(deps.repoRoot)),
      full("resource-kernel-fixture-manifest", () =>
        checkResourceKernelFixtureManifest(deps.repoRoot),
      ),
      full("resource-kernel-pair-mapping", () => checkResourceKernelPairMapping(deps.repoRoot)),
    ],
  };
}

function dependencyAndReviewGroups(
  deps: DoctorDeps,
  options: DoctorOptions,
  state: DoctorCheckDefinitionGroupState,
): DoctorCheckDefinitionGroup[] {
  return [
    dependencyAndDbGroup(deps, options, state),
    {
      id: "review-dispatch",
      definitions: [
        full("review-dispatch-orphan", () => checkReviewDispatchOrphans(deps.repoRoot)),
      ],
    },
  ];
}

function rulesAndProcessGroup(deps: DoctorDeps): DoctorCheckDefinitionGroup {
  return {
    id: "rules-and-process",
    definitions: [
      full("coding-rules", () => checkCodingRules(deps.repoRoot)),
      full("design-language", () => checkDesignLanguage(deps.repoRoot)),
      full("design-doc-owner", () => checkDesignDocOwnerRepo(deps.repoRoot)),
      full("raci-table", () => checkRaciTableRepo(deps.repoRoot)),
      full("dependency-registry", () => checkDependencyRegistry(deps.repoRoot)),
      full("ddd-tdd-rules", () => checkDddTddRules(deps.repoRoot)),
      full("runtime-portability", () => checkRuntimePortability(deps.repoRoot)),
      full("import-specifier", () => checkImportSpecifiers(deps.repoRoot)),
      full("erasable-syntax", () => checkErasableSyntax(deps.repoRoot)),
      full("rule-drift", () => checkRuleDrift(deps.repoRoot)),
      full("model-id-doc-drift", () => checkModelIdDocDrift(deps.repoRoot)),
      full("gate-confirm", () => checkGateConfirm(deps.repoRoot)),
      full("gate-id-format", () => checkGateIdFormat(deps.repoRoot)),
      full("placeholder-deps", () => checkPlaceholderDeps(deps.repoRoot)),
      full("g1-trace", () => checkTraceGate(deps.repoRoot, "G1-trace")),
      full("g3-trace", () => checkTraceGate(deps.repoRoot, "G3-trace")),
      full("rule-automation-closure", () => checkRuleAutomationClosure(deps.repoRoot)),
      full("drive-model-passage", () => checkDriveModelPassage(deps.repoRoot)),
      full("db-currency", () => checkDbCurrency(deps.repoRoot)),
      full("schema-inventory", () => checkSchemaInventory(deps.repoRoot)),
      full("gate-run-coverage", () => checkGateRunCoverage(deps.repoRoot)),
      full("fr-roadmap-coverage", () => checkFrRoadmapCoverage(deps.repoRoot)),
      full("telemetry-closure", () => checkTelemetryClosure(deps.repoRoot)),
      full("cycle-p4-verification", () => checkCycleP4Verification(deps.repoRoot)),
      full("l14-close-audit", () => checkL14CloseAudit(deps.repoRoot)),
    ],
  };
}

export function buildDoctorCheckDefinitionGroups(
  deps: DoctorDeps,
  options: DoctorOptions = {},
): DoctorCheckDefinitionGroup[] {
  const state: DoctorCheckDefinitionGroupState = { dependencyDriftResult: null };

  return [
    {
      id: "plan-governance",
      definitions: [
        full("propagation", () => checkPropagation(deps.repoRoot)),
        full("pair-freeze", () => checkPairFreeze(deps.repoRoot)),
        full("layer-registry", () => checkLayerRegistryDoctor(deps.repoRoot)),
        full("l8-discrepancy-gate", () => checkL8DiscrepancyGateDoctor(deps.repoRoot)),
        full("test-design-naming", () => checkTestDesignNaming(deps.repoRoot)),
        full("module-drift", () => checkModuleDrift(deps.repoRoot)),
        full("memory-sync", () => checkMemorySync(deps.repoRoot)),
        full("asset-drift", () => checkAssetDrift(deps.repoRoot)),
        full("skill-assignment", () => checkSkillAssignment(deps.repoRoot)),
        full("descent-obligation", () => checkDescentObligation(deps.repoRoot)),
        full("change-impact", () => checkChangeImpact(deps.repoRoot)),
        full("change-set-integrity", () => checkChangeSetIntegrity(deps.repoRoot)),
        full("verification-profile", () => checkVerificationProfile(deps.repoRoot)),
        full("branch-kind-check", () => checkBranchKind(deps.repoRoot)),
      ],
    },
    rulesAndProcessGroup(deps),
    {
      id: "runtime-surface",
      definitions: [
        full("runtime-state-location", () => checkRuntimeStateLocation(deps.repoRoot)),
        full("file-placement", () => checkFilePlacementForRepo(deps.repoRoot)),
        full("test-repository-isolation", () => checkTestRepositoryIsolation(deps.repoRoot)),
        full("project-hook", () => checkProjectHooks(deps.repoRoot)),
        full("git-hooks-path", () => checkGitHooksPath(deps.repoRoot)),
        full("github-ci-policy", () => checkGithubCiPolicy(deps.repoRoot)),
        full("codex-hook-adapter", () => checkCodexHookAdapter(deps.repoRoot)),
        full("codex-wrapper-parity", () => checkCodexWrapperParity(deps)),
        full("windows-hide", () => checkWindowsHide(deps.repoRoot)),
        fullAndToolchain("toolchain-pin", () =>
          options.profile === "consumer-toolchain"
            ? checkConsumerToolchain(deps.repoRoot)
            : checkToolchainPin(deps.repoRoot),
        ),
        fullAndToolchain("claude-version-floor", () =>
          checkClaudeVersionFloor({ probePathClaude: deps.probePathClaude }),
        ),
      ],
    },
    {
      id: "completion-and-readability",
      definitions: [
        full("l6-fr-coverage", () => checkL6FrCoverage(deps.repoRoot)),
        full("readability", () => checkReadability(deps.repoRoot)),
        full("runtime-readability", () => checkRuntimeReadability(deps.repoRoot)),
        full("secret-scan", () => checkSecretScan(deps.repoRoot)),
        full("feedback-log", () => checkFeedbackLog(deps.repoRoot)),
        full("l6-completion", () => checkL6Completion(deps.repoRoot)),
        full("doc-split", () => checkDocSplit(deps.repoRoot)),
        full("code-size", () => checkCodeSize(deps.repoRoot)),
        full("l7-completion", () => checkL7Completion(deps.repoRoot)),
        full("roadmap", () => checkRoadmap(deps.repoRoot)),
        full("acceptance-human-step", () => acceptanceHumanStepLintResult(deps.repoRoot)),
      ],
    },
    {
      id: "source-trace",
      definitions: [
        full("impl-plan-trace", () => checkImplPlanTrace(deps.repoRoot)),
        full("oracle-test-trace", () => checkOracleTestTrace(deps.repoRoot)),
        full("tracked-canonical", () => checkTrackedCanonical(deps.repoRoot)),
        full("sub-doc-catalog-drift", () => checkSubDocCatalogDrift(deps.repoRoot)),
        full("sub-doc-schema-integrity", () => checkSubDocSchemaIntegrity(deps.repoRoot)),
        full("sub-doc-section-structure", () => checkSubDocSectionStructure(deps.repoRoot)),
        full("screen-impl-pair-freeze", () => checkScreenImplPairFreeze(deps.repoRoot)),
        full("verification-groups", () => checkVerificationGroupsResult(deps.repoRoot)),
        full("forward-freeze-contracts", () => checkForwardFreezeContractsResult(deps.repoRoot)),
        full("refactor-qa-release-contracts", () =>
          checkRefactorQaReleaseContractsResult(deps.repoRoot),
        ),
      ],
    },
    ...dependencyAndReviewGroups(deps, options, state),
    {
      id: "workflow-and-final",
      definitions: [
        full("improvement-backlog", () => checkImprovementBacklog(deps.repoRoot)),
        full("right-lung-doc-governance", () =>
          checkRightLungDocGovernance(deps.repoRoot, options.hMove),
        ),
        full("g8-integration-workflow", () =>
          checkG8IntegrationWorkflow(deps.repoRoot, options.hMove),
        ),
        full("g9-system-workflow", () => checkG9SystemWorkflow(deps.repoRoot, options.hMove)),
        full("g10-ux-workflow", () => checkG10UxWorkflow(deps.repoRoot, options.hMove)),
        full("lint-wiring", () => checkLintWiring(deps.repoRoot)),
        full("proposal-document-coverage", () => checkProposalDocumentCoverage(deps.repoRoot)),
        full("frontend-design-coverage", () => checkFrontendDesignCoverage(deps.repoRoot)),
        full("handover-prose", () => checkHandoverProse(deps)),
        full("advisory-strict-gate-aging", () =>
          checkAdvisoryGateAging({ repoRoot: deps.repoRoot }),
        ),
      ],
    },
  ];
}
