import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { logicalName } from "../src/shared/logical-scan.ts";
import { RIGHT_ARM_LAYERS } from "../src/vmodel-contract/application/contract-compiler.ts";
import {
  lrgOk,
  requireLayerRegistryDoctor,
  requireLayerRegistryLoader,
  requireLayerRegistryModule,
} from "./support/layer-registry-fixture.ts";

// L7: dev/docs/test-design/harness/L7-unit/L7-vmodel-layer-registry-test-design.md (#2338)。
// 020 (doctor)、022b (v3.1 compiler の不変)、023 (実 file)。

// 作業ツリーを読まず、commit 済みの HEAD の内容を git から得る (repository-read を増やさない)。
function gitShow(path: string): string {
  return execFileSync("git", ["show", `HEAD:${path}`], { encoding: "utf8" });
}

// 一時 repo は導入先の形 (本体の印が無い) なので、移動の前後とも論理名の置き場に書く。
const CONTRACT = logicalName("dev/docs/process/vmodel-contract.yaml");
const REGISTRY = logicalName("dev/docs/process/vmodel-layer-registry.yaml");

function repoWith(registryText?: string): string {
  const root = mkdtempSync(join(tmpdir(), "lrg-"));
  mkdirSync(join(root, dirname(CONTRACT)), { recursive: true });
  const ok = lrgOk();
  writeFileSync(join(root, CONTRACT), YAML.stringify(ok.contract));
  if (registryText !== undefined) {
    writeFileSync(join(root, REGISTRY), registryText);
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
    bad.registry.layers[3].name = "総合テスト"; // v3.1 の名前を拒否する入力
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
    const root = repoWith(gitShow("dev/docs/process/vmodel-layer-registry.yaml"));
    writeFileSync(join(root, CONTRACT), gitShow("dev/docs/process/vmodel-contract.yaml"));
    expect(checkLayerRegistry(loadLayerRegistryInputs(root))).toEqual({
      ok: true,
      findings: [],
    });
  });
});
