import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkRightLungDocGovernance } from "../src/doctor/workflow-quality.ts";
import {
  analyzeRightLungDocGovernance,
  canLoadRightLungDocGovernanceInput,
  loadRightLungDocGovernanceInput,
} from "../src/lint/right-lung-doc-governance.ts";
import {
  createRightLungRepo,
  DSR_PATH,
  finalV2Contract,
  layerOf,
  REGISTRY_PATH,
  type RightLungContract,
  v1Contract,
} from "./support/right-lung-v2-fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function repo(contract: RightLungContract, options?: Parameters<typeof createRightLungRepo>[1]) {
  const fixture = createRightLungRepo(contract, options);
  cleanups.push(fixture.cleanup);
  return fixture.root;
}

function analyze(root: string) {
  return analyzeRightLungDocGovernance(loadRightLungDocGovernanceInput(root));
}

const pathOf = (contract: RightLungContract, layer: string): string =>
  String(layerOf(contract, layer).governance_artifact);
const g11Path = String(layerOf(v1Contract(), "L11").governance_artifact);

describe("right-lung doc governance on the final v2 contract", () => {
  it("CANDIDATE-U-RLG-005: skips the discrepancy gate and keeps the legacy G11 document", () => {
    const root = repo(finalV2Contract());
    const input = loadRightLungDocGovernanceInput(root);

    expect(analyzeRightLungDocGovernance(input)).toEqual({ ok: true, checked: 7, violations: [] });
    expect(input.docs.map((doc) => doc.path)).not.toContain(DSR_PATH);
    expect(input.docs.map((doc) => doc.path)).toContain(g11Path);
  });

  it.each([
    ["required_artifacts", "integration_manifest"],
    ["evidence_families", "IT"],
  ])("CANDIDATE-U-RLG-006: keeps an obligation with an extra %s", (field, value) => {
    const contract = finalV2Contract();
    const l8 = layerOf(contract, "L8");
    l8[field] = [...(l8[field] as string[]), value];
    const result = analyze(repo(contract, { gates: { [DSR_PATH]: "G1" } }));

    expect(result.violations).toEqual([
      expect.objectContaining({ file: DSR_PATH, missing: ["G8-WORKFLOW"] }),
    ]);
  });

  it("CANDIDATE-U-RLG-007: accepts the pre-renumber gate from v31_layers for L9 to L11", () => {
    const contract = finalV2Contract();
    const gates = {
      [pathOf(contract, "L9")]: "G8",
      [pathOf(contract, "L10")]: "G9",
      [pathOf(contract, "L11")]: "G10",
    };

    expect(analyze(repo(contract, { gates })).violations).toEqual([]);
  });

  it.each([
    ["L9", "G7", "G9"],
    ["L9", "G10", "G9"],
    ["L12", "G11", "G12"],
  ])("CANDIDATE-U-RLG-008: rejects %s carrying only %s", (layer, carried, current) => {
    const contract = finalV2Contract();
    const file = pathOf(contract, layer);
    const result = analyze(repo(contract, { gates: { [file]: carried } }));

    expect(result.violations).toEqual([
      expect.objectContaining({ file, missing: [`${current}-WORKFLOW`] }),
    ]);
  });

  it("CANDIDATE-U-RLG-009: does not apply the older gate to the legacy document", () => {
    const result = analyze(repo(finalV2Contract(), { gates: { [g11Path]: "G10" } }));

    expect(result.violations).toEqual([
      expect.objectContaining({ file: g11Path, gate: "G11", missing: ["G11-WORKFLOW"] }),
    ]);
  });

  it("CANDIDATE-U-RLG-010: fails closed when the legacy document is missing", () => {
    const root = repo(finalV2Contract(), { omit: g11Path });

    expect(canLoadRightLungDocGovernanceInput(root)).toBe(false);
    expect(() => loadRightLungDocGovernanceInput(root)).toThrow();
  });

  it.each([
    ["missing", null],
    ["broken YAML", "layers: ["],
    ["no layers", "schema_version: fixture\n"],
    ["empty layers", "layers: []\n"],
    ["string v31_layers", "layers:\n  - { layer: L9, v31_layers: L8 }\n"],
    ["non-string layer", "layers:\n  - { layer: 9, v31_layers: [L8] }\n"],
    ["non-string v31_layers entry", "layers:\n  - { layer: L9, v31_layers: [8] }\n"],
    ["mapping layers", "layers: {}\n"],
  ])("CANDIDATE-U-RLG-012: fails closed when the registry is %s", (_, content) => {
    const root = repo(finalV2Contract());
    if (content === null) rmSync(join(root, REGISTRY_PATH));
    else writeFileSync(join(root, REGISTRY_PATH), content, "utf8");

    expect(canLoadRightLungDocGovernanceInput(root)).toBe(false);
    expect(() => loadRightLungDocGovernanceInput(root)).toThrow();
    expect(checkRightLungDocGovernance(root).ok).toBe(false);
  });

  it("CANDIDATE-U-RLG-011: keeps the v1 judgement and count", () => {
    const contract = v1Contract();
    const file = pathOf(contract, "L9");
    const result = analyze(repo(contract, { gates: { [file]: "G8" } }));

    expect(result.checked).toBe(7);
    expect(result.violations).toEqual([
      expect.objectContaining({ file, missing: ["G9-WORKFLOW"] }),
    ]);
  });
});
