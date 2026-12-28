import {
  analyzeG8IntegrationWorkflow,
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

type WorkflowInput = { evidencePathExists?: (path: string) => boolean };

export function evaluateFinalV2WorkflowGate(input: {
  gate: string;
  key: string;
  repoRoot: string;
  approvalRole: string;
  withHMoveResolver<T extends WorkflowInput>(workflowInput: T): T;
}): { gate: string; applicable: true; passed: boolean; messages: string[] } {
  const { key, repoRoot, gate, approvalRole, withHMoveResolver } = input;
  let workflowPassed: boolean;
  let messages: string[];
  if (key === "G9") {
    const result = analyzeG8IntegrationWorkflow(
      withHMoveResolver(loadG8IntegrationWorkflowInput(repoRoot)),
    );
    workflowPassed = result.ok;
    messages = g8IntegrationWorkflowMessages(result);
  } else if (key === "G10") {
    const result = analyzeG9SystemWorkflow(withHMoveResolver(loadG9SystemWorkflowInput(repoRoot)));
    workflowPassed = result.ok;
    messages = g9SystemWorkflowMessages(result);
  } else {
    const result = analyzeG10UxWorkflow(withHMoveResolver(loadG10UxWorkflowInput(repoRoot)));
    workflowPassed = result.ok;
    messages = g10UxWorkflowMessages(result);
  }
  return {
    gate,
    applicable: true,
    passed: workflowPassed,
    messages: [...messages, `未判定 (review): ${approvalRole}`],
  };
}
