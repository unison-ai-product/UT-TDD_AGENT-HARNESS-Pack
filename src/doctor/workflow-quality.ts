import { existsSync } from "node:fs";
import {
  analyzeFrontendDesignCoverage,
  frontendDesignCoverageMessages,
  loadFrontendDesignCoverageInput,
} from "../lint/frontend-design-coverage.ts";
import {
  analyzeG8IntegrationWorkflow,
  canLoadG8IntegrationWorkflowInput,
  g8IntegrationWorkflowMessages,
  loadG8IntegrationWorkflowInput,
} from "../lint/g8-integration-workflow.ts";
import {
  analyzeG9SystemWorkflow,
  canLoadG9SystemWorkflowInput,
  g9SystemWorkflowMessages,
  loadG9SystemWorkflowInput,
} from "../lint/g9-system-workflow.ts";
import {
  analyzeG10UxWorkflow,
  canLoadG10UxWorkflowInput,
  g10UxWorkflowMessages,
  loadG10UxWorkflowInput,
} from "../lint/g10-ux-workflow.ts";
import {
  analyzeImprovementBacklog,
  loadBacklog as loadImprovementBacklog,
} from "../lint/improvement-backlog.ts";
import { analyzeLintWiring, lintWiringMessages, loadLintWiringInput } from "../lint/lint-wiring.ts";
import {
  analyzeProposalDocumentCoverage,
  loadProposalDocumentCoverageLintInput,
  proposalDocumentCoverageMessages,
} from "../lint/proposal-document-coverage.ts";
import {
  analyzeRightLungDocGovernance,
  canLoadRightLungDocGovernanceInput,
  loadRightLungDocGovernanceInput,
  rightLungDocGovernanceMessages,
} from "../lint/right-lung-doc-governance.ts";
import {
  createHMoveEvidencePathResolver,
  type HMoveContractCheckInput,
  type HMoveDoctorInput,
} from "../restructure/hmove-contract-input.ts";
import { classifyProposalDocumentCoverage } from "../task/classify.ts";

/** 検査 4 の中間入力を受け取る check。1 つでも受け取らなければ doctor を失敗にする (layer-gate-transition)。 */
const HMOVE_CHECK_IDS = [
  "right-lung-doc-governance",
  "g8-integration-workflow",
  "g9-system-workflow",
  "g10-ux-workflow",
] as const;
type HMoveCheckId = (typeof HMOVE_CHECK_IDS)[number];

function receiveHMoveCheck(
  id: HMoveCheckId,
  hMove?: HMoveDoctorInput,
): HMoveContractCheckInput | undefined {
  hMove?.delivered.add(id);
  return hMove?.hMoveCheck;
}

/** 検査 4 では、証跡の実在確認に凍結表の resolver だけを使う。通常の実行では入力をそのまま返す。 */
function withHMoveEvidence<T extends { evidencePathExists?: (path: string) => boolean }>(
  id: HMoveCheckId,
  input: T,
  hMove?: HMoveDoctorInput,
): T {
  const hMoveCheck = receiveHMoveCheck(id, hMove);
  if (hMove && hMoveCheck)
    input.evidencePathExists = createHMoveEvidencePathResolver(hMoveCheck, hMove.hMoveContext);
  return input;
}

export function assertHMoveDelivered(hMove: HMoveDoctorInput): void {
  const missing = HMOVE_CHECK_IDS.filter((id) => !hMove.delivered.has(id));
  if (missing.length > 0) throw new Error(`h_move_input_not_delivered: ${missing.join(", ")}`);
}

/**
 * improvement-backlog lint を hard gate 検査 (PLAN-L7-95、要件 §1.10.G.12 の「構造健全性検証」配線)。
 * IMP 行の malformed/dup/invalid status・candidate/incomplete/unparseable と
 * lower-layer backprop 分類欠落を fail-close。
 */
export function checkImprovementBacklog(repoRoot: string): { messages: string[]; ok: boolean } {
  try {
    const r = analyzeImprovementBacklog(loadImprovementBacklog(repoRoot));
    const bad =
      r.malformedIds.length +
      r.duplicateIds.length +
      r.invalidStatus.length +
      r.invalidCandidate.length +
      r.incompleteRows.length +
      r.unparseableRows.length +
      r.missingBackpropClassification.length;
    if (bad === 0) {
      return {
        messages: [
          `improvement-backlog — OK (backlog 書式健全, entries=${r.total}, open=${r.openCount}, 死蔵行 0, backprop分類欠落 0)`,
        ],
        ok: true,
      };
    }
    return {
      messages: [
        `improvement-backlog — violation: malformed=${r.malformedIds.length}, dup=${r.duplicateIds.length}, invalidStatus=${r.invalidStatus.length}, invalidCandidate=${r.invalidCandidate.length}, incomplete=${r.incompleteRows.length}, unparseable=${r.unparseableRows.length}, missingBackpropClassification=${r.missingBackpropClassification.length}`,
      ],
      ok: false,
    };
  } catch {
    return {
      messages: ["improvement-backlog — violation: docs/improvement-backlog.md could not be read"],
      ok: false,
    };
  }
}

export function checkRightLungDocGovernance(
  repoRoot: string,
  hMove?: HMoveDoctorInput,
): {
  messages: string[];
  ok: boolean;
} {
  const hMoveCheck = receiveHMoveCheck("right-lung-doc-governance", hMove);
  if (!canLoadRightLungDocGovernanceInput(repoRoot, hMoveCheck)) {
    return {
      messages: [
        "right-lung-doc-governance - violation: right-lung test-design docs could not be read",
      ],
      ok: false,
    };
  }
  try {
    const r = analyzeRightLungDocGovernance(loadRightLungDocGovernanceInput(repoRoot, hMoveCheck));
    return { messages: rightLungDocGovernanceMessages(r), ok: r.ok };
  } catch {
    return {
      messages: ["right-lung-doc-governance - violation: right-lung doc check could not run"],
      ok: false,
    };
  }
}

/**
 * lint-wiring meta-gate を hard gate 検査 (PLAN-L7-95、IMP-006)。
 * すべての src/lint module が runtime 経路から到達可能 or DEFERRED 登録済みを fail-close。
 */
export function checkLintWiring(repoRoot: string): { messages: string[]; ok: boolean } {
  try {
    const r = analyzeLintWiring(loadLintWiringInput(repoRoot));
    return { messages: lintWiringMessages(r), ok: r.ok };
  } catch {
    return {
      messages: ["lint-wiring — violation: src/lint modules could not be scanned"],
      ok: false,
    };
  }
}

export function checkFrontendDesignCoverage(repoRoot: string): {
  messages: string[];
  ok: boolean;
} {
  if (!existsSync(repoRoot)) {
    return {
      messages: ["frontend-design-coverage - violation: repo root could not be read"],
      ok: false,
    };
  }
  try {
    const r = analyzeFrontendDesignCoverage(loadFrontendDesignCoverageInput(repoRoot));
    return { messages: frontendDesignCoverageMessages(r), ok: r.ok };
  } catch {
    return {
      messages: ["frontend-design-coverage - violation: FE design coverage check could not run"],
      ok: false,
    };
  }
}

export function checkProposalDocumentCoverage(repoRoot: string): {
  messages: string[];
  ok: boolean;
} {
  if (!existsSync(repoRoot)) {
    return {
      messages: ["proposal-document-coverage - violation: repo root could not be read"],
      ok: false,
    };
  }
  try {
    const r = analyzeProposalDocumentCoverage(
      loadProposalDocumentCoverageLintInput(repoRoot, classifyProposalDocumentCoverage),
    );
    return { messages: proposalDocumentCoverageMessages(r), ok: r.ok };
  } catch {
    return {
      messages: ["proposal-document-coverage - violation: document coverage routing could not run"],
      ok: false,
    };
  }
}

export function checkG8IntegrationWorkflow(
  repoRoot: string,
  hMove?: HMoveDoctorInput,
): {
  messages: string[];
  ok: boolean;
} {
  if (!canLoadG8IntegrationWorkflowInput(repoRoot)) {
    return {
      messages: [
        "g8-integration-workflow - violation: L8 test design or gates.md could not be read",
      ],
      ok: false,
    };
  }
  try {
    const r = analyzeG8IntegrationWorkflow(
      withHMoveEvidence("g8-integration-workflow", loadG8IntegrationWorkflowInput(repoRoot), hMove),
    );
    return { messages: g8IntegrationWorkflowMessages(r), ok: r.ok };
  } catch {
    return {
      messages: ["g8-integration-workflow - violation: G8 workflow check could not run"],
      ok: false,
    };
  }
}

export function checkG9SystemWorkflow(
  repoRoot: string,
  hMove?: HMoveDoctorInput,
): {
  messages: string[];
  ok: boolean;
} {
  if (!canLoadG9SystemWorkflowInput(repoRoot)) {
    return {
      messages: ["g9-system-workflow - violation: L9 test design or gates.md could not be read"],
      ok: false,
    };
  }
  try {
    const r = analyzeG9SystemWorkflow(
      withHMoveEvidence("g9-system-workflow", loadG9SystemWorkflowInput(repoRoot), hMove),
    );
    return { messages: g9SystemWorkflowMessages(r), ok: r.ok };
  } catch {
    return {
      messages: ["g9-system-workflow - violation: G9 workflow check could not run"],
      ok: false,
    };
  }
}

export function checkG10UxWorkflow(
  repoRoot: string,
  hMove?: HMoveDoctorInput,
): {
  messages: string[];
  ok: boolean;
} {
  if (!canLoadG10UxWorkflowInput(repoRoot)) {
    return {
      messages: ["g10-ux-workflow - violation: L10 UX design or gates.md could not be read"],
      ok: false,
    };
  }
  try {
    const r = analyzeG10UxWorkflow(
      withHMoveEvidence("g10-ux-workflow", loadG10UxWorkflowInput(repoRoot), hMove),
    );
    return { messages: g10UxWorkflowMessages(r), ok: r.ok };
  } catch {
    return {
      messages: ["g10-ux-workflow - violation: G10 workflow check could not run"],
      ok: false,
    };
  }
}
