import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  register: { schema_version: "ut-tdd.l8-discrepancy-register/v1", discrepancies: [] as unknown[] },
  finalStage: true,
  slotPassed: true,
  consumerRoot: false,
  workflowCalls: 0,
  rightArmCalls: [] as string[],
}));

vi.mock("../src/vmodel-contract/adapters/yaml-contract-loader.ts", () => ({
  VMODEL_CONTRACT_PATH: "docs/process/vmodel-contract.yaml",
  loadCompiledRightArmRegistry: () => ({
    contractRevision: "ut-tdd.vmodel-contract/v2",
    obligations: ["G8", "G9", "G10", "G11"].map((gate) => ({ gate, approvalRole: "TL/reviewer" })),
    pairExceptions: [{ layer: state.finalStage ? "L12" : "L11" }],
  }),
}));
vi.mock("../src/vmodel-contract/adapters/discrepancy-register-loader.ts", () => ({
  loadDiscrepancyRegister: () => state.register,
}));
vi.mock("../src/lint/g8-integration-workflow.ts", () => ({
  canLoadG8IntegrationWorkflowInput: () => true,
  loadG8IntegrationWorkflowInput: () => ({ repoRoot: process.cwd() }),
  analyzeG8IntegrationWorkflow: () => {
    state.workflowCalls += 1;
    return { ok: true };
  },
  g8IntegrationWorkflowMessages: () => ["integration-workflow"],
}));
vi.mock("../src/lint/g9-system-workflow.ts", () => ({
  loadG9SystemWorkflowInput: () => ({ repoRoot: process.cwd() }),
  analyzeG9SystemWorkflow: () => {
    state.workflowCalls += 1;
    return { ok: true };
  },
  g9SystemWorkflowMessages: () => ["system-workflow"],
}));
vi.mock("../src/lint/g10-ux-workflow.ts", () => ({
  loadG10UxWorkflowInput: () => ({ repoRoot: process.cwd() }),
  analyzeG10UxWorkflow: () => {
    state.workflowCalls += 1;
    return { ok: true };
  },
  g10UxWorkflowMessages: () => ["ux-workflow"],
}));
vi.mock("../src/gate/right-arm-static.ts", () => ({
  evaluateRightArmStaticGate: (gate: string) => {
    state.rightArmCalls.push(gate);
    return { passed: state.slotPassed, messages: ["right-arm-slot"] };
  },
}));
vi.mock("../src/shared/design-root.ts", () => ({
  resolveDesignRoot: () => (state.consumerRoot ? "docs/design" : "docs/design/harness"),
  isHarnessDesignRoot: (root: string) => root === "docs/design/harness",
}));

import { evaluateStaticGate } from "../src/gate/static.ts";
import { dsrOk } from "./support/discrepancy-register-fixture.ts";

describe("layer-gate-transition final v2 static dispatch", () => {
  beforeEach(() => {
    state.register = dsrOk();
    state.finalStage = true;
    state.slotPassed = true;
    state.consumerRoot = false;
    state.workflowCalls = 0;
    state.rightArmCalls = [];
  });

  it("CANDIDATE-U-LGTRANS-007: path-only v2 keeps old G8 integration dispatch", () => {
    state.finalStage = false;
    const result = evaluateStaticGate({ gate: "G8", repoRoot: process.cwd() });
    expect(result.passed).toBe(true);
    expect(result.messages).toContain("integration-workflow");
  });

  it("CANDIDATE-U-LGTRANS-015: new G8 evaluates only the discrepancy register", () => {
    const green = evaluateStaticGate({ gate: "G8", repoRoot: process.cwd() });
    expect(green.passed).toBe(true);
    expect(green.messages.join("\n")).toContain("l8-discrepancy-gate - ok");

    state.register = { ...dsrOk(), schema_version: "invalid" };
    const invalid = evaluateStaticGate({ gate: "G8", repoRoot: process.cwd() });
    expect(invalid.passed).toBe(false);
    expect(invalid.messages.join("\n")).toContain("dr.schema_invalid");
  });

  it("CANDIDATE-U-LGTRANS-017–019: old-placement consumers run right-arm checks without harness loaders", () => {
    state.consumerRoot = true;
    const result = evaluateStaticGate({ gate: "G9", repoRoot: process.cwd() });
    expect(result.passed).toBe(true);
    expect(result.messages).toContain("right-arm-slot");
    expect(result.messages).not.toContain("integration-workflow");
    expect(state.workflowCalls).toBe(0);
    expect(state.rightArmCalls).toEqual(["G9"]);
  });

  it("CANDIDATE-U-LGTRANS-015: consumer G8 still fails when the discrepancy register is invalid", () => {
    state.consumerRoot = true;
    state.register = { ...dsrOk(), schema_version: "invalid" };
    const result = evaluateStaticGate({ gate: "G8", repoRoot: process.cwd() });
    expect(result.passed).toBe(false);
    expect(result.messages.join("\n")).toContain("dr.schema_invalid");
    expect(state.workflowCalls).toBe(0);
    expect(state.rightArmCalls).toEqual([]);
  });

  it.each([
    ["G9", "integration-workflow"],
    ["G10", "system-workflow"],
    ["G11", "ux-workflow"],
  ])("CANDIDATE-U-LGTRANS-017/018/019: %s uses its final v2 role consumer", (gate, expected) => {
    const result = evaluateStaticGate({ gate, repoRoot: process.cwd() });
    expect(result.passed).toBe(true);
    expect(result.messages).toContain(expected);
    expect(result.messages).not.toContain("right-arm-slot");
    expect(state.rightArmCalls).toEqual([]);
  });

  it("CANDIDATE-U-LGTRANS-017/018/019: consumer G9-G11 still fail on a missing right-arm slot", () => {
    state.consumerRoot = true;
    state.slotPassed = false;
    for (const gate of ["G9", "G10", "G11"]) {
      const result = evaluateStaticGate({ gate, repoRoot: process.cwd() });
      expect(result.passed, gate).toBe(false);
      expect(result.messages).toContain("right-arm-slot");
    }
  });
});
