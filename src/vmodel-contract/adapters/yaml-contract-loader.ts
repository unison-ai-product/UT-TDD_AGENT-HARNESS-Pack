import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import YAML from "yaml";
import { isHarnessSourceCheckout } from "../../git/harness-source-checkout.ts";
import { resolveGateAssetOverride } from "../../shared/dual-root-docs.ts";
import { logicalName } from "../../shared/logical-scan.ts";
import {
  type CompiledRightArmRegistry,
  compileRightArmContract,
} from "../application/contract-compiler.ts";
import { finalizeRegistry } from "../application/contract-compiler-core.ts";

export const VMODEL_CONTRACT_PATH = "docs/process/vmodel-contract.yaml";

function resolveConsumerGovernancePaths(
  raw: Record<string, unknown>,
  compiled: CompiledRightArmRegistry,
): CompiledRightArmRegistry {
  const layers = raw.layers;
  if (!Array.isArray(layers)) return compiled;
  const obligations = compiled.obligations.map((obligation) => {
    const mapped = {
      ...obligation,
      governanceArtifact: logicalName(obligation.governanceArtifact),
    };
    if (!obligation.legacyObligations) return mapped;
    return {
      ...mapped,
      legacyObligations: obligation.legacyObligations.map((entry) => {
        return {
          ...entry,
          governanceArtifact: logicalName(entry.governanceArtifact),
        };
      }),
    };
  });
  return finalizeRegistry(raw, obligations, compiled.pairExceptions);
}

export function loadCompiledRightArmRegistry(
  repoRoot = process.cwd(),
  sourceText?: string,
): CompiledRightArmRegistry {
  const path = () =>
    resolveGateAssetOverride(repoRoot, VMODEL_CONTRACT_PATH) ?? VMODEL_CONTRACT_PATH;
  const source = sourceText ?? readFileSync(resolve(repoRoot, path()), "utf8");
  const raw = YAML.parse(source);
  const compiled = compileRightArmContract(raw);
  return isHarnessSourceCheckout(repoRoot) ||
    typeof raw !== "object" ||
    raw === null ||
    Array.isArray(raw)
    ? compiled
    : resolveConsumerGovernancePaths(raw as Record<string, unknown>, compiled);
}
