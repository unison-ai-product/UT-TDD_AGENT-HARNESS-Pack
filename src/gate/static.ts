import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { lintG1Trace } from "../lint/g1-trace.ts";
import { lintG3Trace } from "../lint/g3-trace.ts";
import {
  analyzeG8IntegrationWorkflow,
  canLoadG8IntegrationWorkflowInput,
  g8IntegrationWorkflowMessages,
  loadG8IntegrationWorkflowInput,
} from "../lint/g8-integration-workflow.ts";
import {
  analyzeG9SystemWorkflow,
  g9SystemWorkflowMessages,
  loadG9SystemWorkflowInput,
} from "../lint/g9-system-workflow.ts";
import {
  analyzeG10UxWorkflow,
  g10UxWorkflowMessages,
  loadG10UxWorkflowInput,
} from "../lint/g10-ux-workflow.ts";
import { readGateAssetText } from "../lint/gate-confirm.ts";
import {
  analyzeImplPlanTrace,
  implPlanTraceMessages,
  loadImplPlanTraceInput,
} from "../lint/impl-plan-trace.ts";
import {
  analyzeOracleTestTrace,
  loadOracleTestTraceInput,
  oracleTestTraceMessages,
} from "../lint/oracle-test-trace.ts";
import {
  createHMoveEvidencePathResolver,
  type HMoveContractCheckInput,
  type HMoveEvidenceContext,
  hMoveContractSourceText,
} from "../restructure/hmove-contract-input.ts";
import {
  isHarnessDesignRoot,
  resolveDesignRoot,
  resolveVModelRoots,
} from "../shared/design-root.ts";
import { placedDocId } from "../shared/dual-root-docs.ts";
import {
  analyzePairFreeze,
  analyzeVerificationGroups,
  designLayerFromPath,
  isDesignSubDoc,
  loadPairDocs,
  type PairDoc,
  pairFreezeMessages,
  verificationGroupMessages,
} from "../vmodel/lint.ts";
import { loadDiscrepancyRegister } from "../vmodel-contract/adapters/discrepancy-register-loader.ts";
import {
  loadCompiledRightArmRegistry,
  VMODEL_CONTRACT_PATH,
} from "../vmodel-contract/adapters/yaml-contract-loader.ts";
import { VMODEL_CONTRACT_SCHEMA_V2 } from "../vmodel-contract/application/contract-compiler.ts";
import { checkDiscrepancyRegister } from "../vmodel-contract/application/discrepancy-register.ts";
import { evaluateRightArmStaticGate } from "./right-arm-static.ts";
import { evaluateFinalV2WorkflowGate } from "./static-v2-workflow.ts";

export {
  checkPairRetirement,
  checkPairRetirementFromEnvironment,
  type PairRetirementCheck,
} from "./pair-retirement.ts";

const REVIEW_ONLY_STATIC_GATES = new Set(["G0.5", "R4"]);

export interface StaticGateInput {
  gate: string;
  repoRoot?: string;
  coverageSummaryPath?: string;
  coverageThreshold?: number;
  hMoveCheck?: HMoveContractCheckInput;
  hMoveContext?: HMoveEvidenceContext;
}

export interface StaticGateResult {
  gate: string;
  passed: boolean;
  applicable: boolean;
  messages: string[];
  reasons?: CoverageFailureReason[];
}

export type CoverageFailureReason =
  | "coverage_evidence_missing"
  | "coverage_summary_unreadable"
  | "coverage_below_threshold";

export interface CoverageSummaryResult {
  ok: boolean;
  pct: number | null;
  threshold: number;
  message: string;
  reasons?: CoverageFailureReason[];
}

export interface LayerPairGateResult {
  ok: boolean;
  gate: string;
  layer: string;
  total: number;
  confirmed: number;
  placeholder: number;
  draft: number;
  orphanPaths: string[];
  mockMissing: boolean;
  messages: string[];
}

type IstanbulCoverageSummary = {
  total?: {
    lines?: { pct?: unknown };
    statements?: { pct?: unknown };
  };
};

function gateKey(gate: string): string {
  return gate.trim().toUpperCase();
}

export function analyzeLayerPairGate(
  docs: PairDoc[],
  gate: string,
  layerInput: string | { layer: string; l10PairPath: string },
): LayerPairGateResult {
  const layer = typeof layerInput === "string" ? layerInput : layerInput.layer;
  const l10PairPath =
    typeof layerInput === "string"
      ? "docs/test-design/harness/L10-ux-validation-test-design.md"
      : layerInput.l10PairPath;
  const pair = analyzePairFreeze(docs);
  const layerDocs = docs.filter(
    (doc) => isDesignSubDoc(doc) && designLayerFromPath(doc.path) === layer,
  );
  const orphanPaths = pair.orphans
    .filter((orphan) => designLayerFromPath(orphan.path) === layer)
    .map((orphan) => orphan.path)
    .sort();
  const confirmed = layerDocs.filter((doc) => doc.status === "confirmed").length;
  const placeholder = layerDocs.filter((doc) => doc.status === "placeholder").length;
  const draft = layerDocs.length - confirmed - placeholder;
  // wireframe mock は L2↔L10 pair の ③ doc を指す (旧 self-pair は PLAN-RECOVERY-09 で撤去)
  const mockMissing =
    layer === "L2" &&
    !layerDocs.some(
      (doc) => doc.path.endsWith("/wireframe.md") && doc.pairArtifact === l10PairPath,
    );
  const ok = layerDocs.length > 0 && draft === 0 && orphanPaths.length === 0 && !mockMissing;
  const head = `${gate.toLowerCase()}-pair`;
  const details = `${layer} total=${layerDocs.length}, confirmed=${confirmed}, placeholder=${placeholder}, draft=${draft}, orphans=${orphanPaths.length}`;
  const messages = ok
    ? [`${head} - OK (${details})`]
    : [
        `${head} - violation (${details}${mockMissing ? ", mock=missing" : ""})`,
        ...(orphanPaths.length > 0 ? [`${head} - orphan paths: ${orphanPaths.join(", ")}`] : []),
      ];
  return {
    ok,
    gate,
    layer,
    total: layerDocs.length,
    confirmed,
    placeholder,
    draft,
    orphanPaths,
    mockMissing,
    messages,
  };
}

function evaluateLayerPairGate(gate: string, layer: string, repoRoot: string): StaticGateResult {
  const testDesignRoot = resolveVModelRoots(repoRoot).testDesignRoot;
  const l10PairPath =
    layer === "L2" && testDesignRoot === "dev/docs/test-design/harness"
      ? placedDocId("docs/test-design/harness/L10-ux-validation-test-design.md")
      : `${testDesignRoot}/L10-ux-validation-test-design.md`;
  const result = analyzeLayerPairGate(loadPairDocs(repoRoot), gate, {
    layer,
    l10PairPath,
  });
  return { gate, applicable: true, passed: result.ok, messages: result.messages };
}

function combineStaticGates(gate: string, parts: StaticGateResult[]): StaticGateResult {
  return {
    gate,
    applicable: parts.some((part) => part.applicable),
    passed: parts.every((part) => part.passed),
    messages: parts.flatMap((part) => part.messages),
  };
}

export function readCoverageSummary(path: string, threshold = 80): CoverageSummaryResult {
  if (!existsSync(path)) {
    return {
      ok: false,
      pct: null,
      threshold,
      message: `g7-coverage - violation: coverage summary not found (${path}); run test coverage before G7`,
      reasons: ["coverage_evidence_missing"],
    };
  }

  let parsed: IstanbulCoverageSummary;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as IstanbulCoverageSummary;
  } catch {
    return {
      ok: false,
      pct: null,
      threshold,
      message: `g7-coverage - violation: coverage summary is not valid JSON (${path})`,
      reasons: ["coverage_summary_unreadable"],
    };
  }

  const pct =
    typeof parsed?.total?.lines?.pct === "number"
      ? parsed.total.lines.pct
      : typeof parsed?.total?.statements?.pct === "number"
        ? parsed.total.statements.pct
        : null;
  if (pct == null) {
    return {
      ok: false,
      pct: null,
      threshold,
      message: `g7-coverage - violation: coverage summary missing total.lines.pct (${path})`,
      reasons: ["coverage_summary_unreadable"],
    };
  }
  const ok = pct >= threshold;
  return {
    ok,
    pct,
    threshold,
    message: ok
      ? `g7-coverage - OK (${pct}% >= ${threshold}%)`
      : `g7-coverage - violation: ${pct}% < ${threshold}%`,
    ...(!ok ? { reasons: ["coverage_below_threshold"] as CoverageFailureReason[] } : {}),
  };
}

function evaluateG7(input: StaticGateInput, repoRoot: string): StaticGateResult {
  const docs = loadPairDocs(repoRoot);
  const pair = analyzePairFreeze(docs);
  const groups = analyzeVerificationGroups(docs, pair.orphans);
  const l0l7 = groups.find((g) => g.id === "L0-L7");

  const impl = analyzeImplPlanTrace(loadImplPlanTraceInput(repoRoot));
  const oracle = analyzeOracleTestTrace(loadOracleTestTraceInput(repoRoot));
  const coveragePath =
    input.coverageSummaryPath ?? join(repoRoot, "coverage", "coverage-summary.json");
  const coverage = readCoverageSummary(coveragePath, input.coverageThreshold ?? 80);

  const messages = [
    ...pairFreezeMessages(pair),
    ...(l0l7 ? verificationGroupMessages([l0l7]) : ["g7-static - violation: L0-L7 group missing"]),
    ...implPlanTraceMessages(impl),
    ...oracleTestTraceMessages(oracle, repoRoot),
    coverage.message,
  ];
  const passed = pair.ok && Boolean(l0l7?.frozen) && impl.ok && oracle.ok && coverage.ok;

  return {
    gate: input.gate,
    applicable: true,
    passed,
    ...(coverage.reasons ? { reasons: coverage.reasons } : {}),
    messages: passed
      ? [
          `g7-static - OK (4 artifact trace proxies + implementation evidence + coverage)`,
          ...messages,
        ]
      : [`g7-static - failed (G7 requires trace evidence and coverage >=80%)`, ...messages],
  };
}

function evaluateHarnessEvidenceGate(
  input: StaticGateInput,
  key: string,
  repoRoot: string,
): StaticGateResult | undefined {
  let compiledRegistry: ReturnType<typeof loadCompiledRightArmRegistry> | undefined;
  const getRegistry = () =>
    (compiledRegistry ??= loadCompiledRightArmRegistry(
      repoRoot,
      input.hMoveCheck
        ? hMoveContractSourceText(input.hMoveCheck)
        : readGateAssetText(repoRoot, VMODEL_CONTRACT_PATH),
    ));
  if (["G8", "G9", "G10", "G11"].includes(key)) {
    const registry = getRegistry();
    const finalV2 =
      registry.contractRevision === VMODEL_CONTRACT_SCHEMA_V2 &&
      registry.pairExceptions.some((exception) => exception.layer === "L12");
    if (finalV2) {
      const obligation = registry.obligations.find((entry) => entry.gate === key);
      if (!obligation) throw new Error(`contract has no obligation for ${key}`);
      if (key === "G8") {
        const result = checkDiscrepancyRegister(loadDiscrepancyRegister(repoRoot));
        const messages = result.ok
          ? [`l8-discrepancy-gate - ok (${result.count} entries)`]
          : result.findings.map((finding) => `l8-discrepancy-gate - violation: ${finding}`);
        return {
          gate: input.gate,
          applicable: true,
          passed: result.ok,
          messages: [...messages, `未判定 (review): ${obligation.approvalRole}`],
        };
      }
      if (!isHarnessDesignRoot(resolveDesignRoot(repoRoot)) && !input.hMoveCheck) {
        const result = evaluateRightArmStaticGate(key, repoRoot);
        return { gate: input.gate, applicable: true, ...result };
      }
      const withHMoveResolver = <T extends { evidencePathExists?: (path: string) => boolean }>(
        workflowInput: T,
      ): T => {
        if (input.hMoveCheck && input.hMoveContext)
          workflowInput.evidencePathExists = createHMoveEvidencePathResolver(
            input.hMoveCheck,
            input.hMoveContext,
          );
        return workflowInput;
      };
      return evaluateFinalV2WorkflowGate({
        key,
        gate: input.gate,
        repoRoot,
        approvalRole: obligation.approvalRole,
        withHMoveResolver,
      });
    }
  }
  if (key === "G8" && canLoadG8IntegrationWorkflowInput(repoRoot)) {
    const workflowInput = loadG8IntegrationWorkflowInput(repoRoot);
    if (input.hMoveCheck && input.hMoveContext)
      workflowInput.evidencePathExists = createHMoveEvidencePathResolver(
        input.hMoveCheck,
        input.hMoveContext,
      );
    const workflow = analyzeG8IntegrationWorkflow(workflowInput);
    const registry = getRegistry();
    const obligation = registry.obligations.find((entry) => entry.gate === key);
    if (!obligation) throw new Error(`contract has no obligation for ${key}`);
    return {
      gate: input.gate,
      applicable: true,
      passed: workflow.ok,
      messages: [
        ...g8IntegrationWorkflowMessages(workflow),
        `未判定 (review): ${obligation.approvalRole}`,
      ],
    };
  }
  if (key === "G9" && isHarnessDesignRoot(resolveDesignRoot(repoRoot))) {
    const workflowInput = loadG9SystemWorkflowInput(repoRoot);
    if (input.hMoveCheck && input.hMoveContext)
      workflowInput.evidencePathExists = createHMoveEvidencePathResolver(
        input.hMoveCheck,
        input.hMoveContext,
      );
    const workflow = analyzeG9SystemWorkflow(workflowInput);
    const registry = getRegistry();
    const obligation = registry.obligations.find((entry) => entry.gate === key);
    if (!obligation) throw new Error(`contract has no obligation for ${key}`);
    return {
      gate: input.gate,
      applicable: true,
      passed: workflow.ok,
      messages: [
        ...g9SystemWorkflowMessages(workflow),
        `未判定 (review): ${obligation.approvalRole}`,
      ],
    };
  }
  if (key === "G10" && isHarnessDesignRoot(resolveDesignRoot(repoRoot))) {
    const workflowInput = loadG10UxWorkflowInput(repoRoot);
    if (input.hMoveCheck && input.hMoveContext)
      workflowInput.evidencePathExists = createHMoveEvidencePathResolver(
        input.hMoveCheck,
        input.hMoveContext,
      );
    const workflow = analyzeG10UxWorkflow(workflowInput);
    const registry = getRegistry();
    const obligation = registry.obligations.find((entry) => entry.gate === key);
    if (!obligation) throw new Error(`contract has no obligation for ${key}`);
    return {
      gate: input.gate,
      applicable: true,
      passed: workflow.ok,
      messages: [...g10UxWorkflowMessages(workflow), `未判定 (review): ${obligation.approvalRole}`],
    };
  }
  if (key === "G8" || key === "G9" || key === "G10") {
    const result = evaluateRightArmStaticGate(key, repoRoot, input.hMoveCheck);
    return { gate: input.gate, applicable: true, ...result };
  }
  return undefined;
}

export function evaluateStaticGate(input: StaticGateInput): StaticGateResult {
  const repoRoot = input.repoRoot ?? process.cwd();
  const key = gateKey(input.gate);

  if (input.hMoveCheck && !["G8", "G9", "G10"].includes(key)) {
    return {
      gate: input.gate,
      applicable: true,
      passed: false,
      messages: ["static gate - violation: hMoveCheck is only valid for G8, G9, or G10"],
    };
  }
  if (Boolean(input.hMoveCheck) !== Boolean(input.hMoveContext)) {
    return {
      gate: input.gate,
      applicable: true,
      passed: false,
      messages: ["static gate - violation: hMoveCheck and hMoveContext must be provided together"],
    };
  }

  try {
    if (
      ["G1", "G1-TRACE", "G2", "G3", "G3-TRACE", "G4", "G5", "G6", "G7"].includes(key) &&
      !statSync(repoRoot).isDirectory()
    ) {
      throw new Error("repo root is not a directory");
    }
    if (key === "G1" || key === "G1-TRACE") {
      const result = lintG1Trace(repoRoot);
      return combineStaticGates(input.gate, [
        evaluateLayerPairGate(input.gate, "L1", repoRoot),
        { gate: input.gate, applicable: true, passed: result.ok, messages: result.messages },
      ]);
    }
    if (key === "G2") {
      return evaluateLayerPairGate(input.gate, "L2", repoRoot);
    }
    if (key === "G3" || key === "G3-TRACE") {
      const result = lintG3Trace(repoRoot);
      return combineStaticGates(input.gate, [
        evaluateLayerPairGate(input.gate, "L3", repoRoot),
        { gate: input.gate, applicable: true, passed: result.ok, messages: result.messages },
      ]);
    }
    if (key === "G4") return evaluateLayerPairGate(input.gate, "L4", repoRoot);
    if (key === "G5") return evaluateLayerPairGate(input.gate, "L5", repoRoot);
    if (key === "G6") return evaluateLayerPairGate(input.gate, "L6", repoRoot);
    if (key === "G7") return evaluateG7(input, repoRoot);
    const workflowGate = evaluateHarnessEvidenceGate(input, key, repoRoot);
    if (workflowGate) return workflowGate;
    if (key === "G11" || key === "G12" || key === "G13" || key === "G14") {
      const result = evaluateRightArmStaticGate(key, repoRoot, input.hMoveCheck);
      return { gate: input.gate, applicable: true, ...result };
    }
  } catch (e) {
    return {
      gate: input.gate,
      applicable: true,
      passed: false,
      messages: [`static gate - violation: deterministic check could not run (${String(e)})`],
    };
  }

  if (REVIEW_ONLY_STATIC_GATES.has(key)) {
    return {
      gate: input.gate,
      applicable: false,
      passed: true,
      messages: ["static gate - n/a (review-tier gate has no deterministic static check)"],
    };
  }

  return {
    gate: input.gate,
    applicable: false,
    passed: false,
    messages: ["static gate - violation: no deterministic check registered for this gate"],
  };
}
