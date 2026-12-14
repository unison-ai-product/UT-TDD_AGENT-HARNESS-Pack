import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { RIGHT_ARM_LAYERS } from "../src/vmodel-contract/application/contract-compiler.ts";
import {
  lrgOk,
  requireLayerRegistryDoctor,
  requireLayerRegistryLoader,
  requireLayerRegistryModule,
} from "./support/layer-registry-fixture.ts";

// L7: docs/test-design/harness/L7-vmodel-layer-registry-test-design.md (#2338)。
// 020 (doctor)、022b (v3.1 compiler の不変)、023 (実 file)。

// 作業ツリーを読まず、commit 済みの HEAD の内容を git から得る (repository-read を増やさない)。
function gitShow(path: string): string {
  return execFileSync("git", ["show", `HEAD:${path}`], { encoding: "utf8" });
}

function repoWith(registryText?: string): string {
  const root = mkdtempSync(join(tmpdir(), "lrg-"));
  mkdirSync(join(root, "docs", "process"), { recursive: true });
  const ok = lrgOk();
  writeFileSync(join(root, "docs", "process", "vmodel-contract.yaml"), YAML.stringify(ok.contract));
  if (registryText !== undefined) {
    writeFileSync(join(root, "docs", "process", "vmodel-layer-registry.yaml"), registryText);
  }
  return root;
}

describe("vmodel layer registry doctor Red candidates", () => {
  it("U-LRG-020: doctor reports ok / violation / unreadable fail-close", async () => {
    const { checkLayerRegistryDoctor } = await requireLayerRegistryDoctor();
    const good = checkLayerRegistryDoctor(repoWith(YAML.stringify(lrgOk().registry)));
    expect(good.ok).toBe(true);
    expect(good.messages.some((m) => m.startsWith("layer-registry - ok:"))).toBe(true);

    const bad = lrgOk();
    bad.registry.layers[3].name = "総合テスト";
    const violated = checkLayerRegistryDoctor(repoWith(YAML.stringify(bad.registry)));
    expect(violated.ok).toBe(false);
    expect(violated.messages.some((m) => m.startsWith("layer-registry - violation: lr."))).toBe(
      true,
    );

    for (const root of [repoWith(), repoWith("layers: [unclosed")]) {
      const r = checkLayerRegistryDoctor(root);
      expect(r.ok).toBe(false);
      expect(r.messages).toContain("layer-registry - violation: registry could not be read");
    }
  });

  it("U-LRG-020: layer-registry is registered in the full doctor group", () => {
    const text = gitShow("src/doctor/check-definition-groups.ts");
    expect(text).toMatch(/full\(\s*"layer-registry"/);
  });

  it("U-LRG-022b: v3.1 compiler numbering stays untouched (regression fence)", () => {
    expect(RIGHT_ARM_LAYERS).toEqual(["L8", "L9", "L10", "L11", "L12", "L13", "L14"]);
  });

  it("U-LRG-023: the real registry and contract pass", async () => {
    const { loadLayerRegistryInputs } = await requireLayerRegistryLoader();
    const { checkLayerRegistry } = await requireLayerRegistryModule();
    const root = repoWith(gitShow("docs/process/vmodel-layer-registry.yaml"));
    writeFileSync(
      join(root, "docs", "process", "vmodel-contract.yaml"),
      gitShow("docs/process/vmodel-contract.yaml"),
    );
    expect(checkLayerRegistry(loadLayerRegistryInputs(root))).toEqual({
      ok: true,
      findings: [],
    });
  });
});
