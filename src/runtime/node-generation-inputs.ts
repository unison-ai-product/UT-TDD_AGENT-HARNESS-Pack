import { existsSync } from "node:fs";
import { join } from "node:path";
import { dualRootDirs } from "../shared/dual-root-docs.ts";

export type GenerationInputName = "provenance" | "builder";
export type GenerationInputSelection =
  | { ok: true; path: string }
  | { ok: false; reason: "missing" | "ambiguous" };

const INPUT_PATHS: Readonly<Record<GenerationInputName, string>> = {
  provenance: "dev/docs/governance/node-toolchain-provenance.json",
  builder: "dev/scripts/build-node.mjs",
};

/**
 * Node generation の入力を、旧・新の配置からちょうど 1 つ選ぶ (node-generation-input-placement.md §2)。
 * 両方にあるときは内容が同じでも選ばない。`INPUT_PATHS` は再編の変換で新配置の形に書き換わりうるので、
 * 旧配置の形へ戻してから候補を作る。
 */
export function selectGenerationInput(
  repoRoot: string,
  name: GenerationInputName,
): GenerationInputSelection {
  const found = dualRootDirs(INPUT_PATHS[name].replace(/^dev\//, "")).filter((path) =>
    existsSync(join(repoRoot, path)),
  );
  if (found.length === 1) return { ok: true, path: found[0] };
  return { ok: false, reason: found.length === 0 ? "missing" : "ambiguous" };
}
