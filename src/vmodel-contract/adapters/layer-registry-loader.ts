import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import YAML from "yaml";
import { logicalDocPath } from "../../shared/logical-scan.ts";

export const LAYER_REGISTRY_PATH = "dev/docs/process/vmodel-layer-registry.yaml";
export const LAYER_REGISTRY_CONTRACT_PATH = "dev/docs/process/vmodel-contract.yaml";

export class LayerRegistryUnreadable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LayerRegistryUnreadable";
  }
}

// この 2 file 以外は読まない (L6 §5)。
export function loadLayerRegistryInputs(repoRoot: string): {
  registry: unknown;
  contract: unknown;
} {
  try {
    return {
      registry: YAML.parse(
        readFileSync(resolve(repoRoot, logicalDocPath(repoRoot, LAYER_REGISTRY_PATH)), "utf8"),
      ),
      contract: YAML.parse(
        readFileSync(
          resolve(repoRoot, logicalDocPath(repoRoot, LAYER_REGISTRY_CONTRACT_PATH)),
          "utf8",
        ),
      ),
    };
  } catch (error) {
    throw new LayerRegistryUnreadable(error instanceof Error ? error.message : String(error));
  }
}
