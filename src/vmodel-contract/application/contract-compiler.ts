import {
  assertExceptionLayers,
  assertLayerTopology,
  assertUniqueReferences,
  assertV1GovernancePath,
  type CompiledRightArmRegistry,
  compilePairExceptions,
  compileRightArmObligations,
  contractLayers,
  finalizeRegistry,
  record,
  strictPairException,
  type UnknownRecord,
} from "./contract-compiler-core.ts";
import { compileRightArmContractV2, VMODEL_CONTRACT_SCHEMA_V2 } from "./contract-compiler-v2.ts";

export const VMODEL_CONTRACT_SCHEMA_V1 = "ut-tdd.vmodel-contract/v1";

export {
  type CompiledLegacyObligation,
  type CompiledPairException,
  type CompiledRightArmRegistry,
  type CompiledVerificationObligation,
  RIGHT_ARM_LAYERS,
  VMODEL_LAYERS,
} from "./contract-compiler-core.ts";
export { VMODEL_CONTRACT_SCHEMA_V2 } from "./contract-compiler-v2.ts";

/** schema v1 の正本 v3.1 契約。入力・出力・`docs/` の path 検査・L11/L13 例外を変えない。 */
function compileRightArmContractV1(contract: UnknownRecord): CompiledRightArmRegistry {
  const layers = contractLayers(contract);
  assertLayerTopology(layers);
  const obligations = compileRightArmObligations(layers, assertV1GovernancePath);
  assertUniqueReferences(obligations);
  const pairExceptions = compilePairExceptions(contract, layers, strictPairException);
  assertExceptionLayers(pairExceptions, ["L11", "L13"]);
  return finalizeRegistry(contract, obligations, pairExceptions);
}

/** `schema_version` の marker で v1 / v2 を振り分ける (layer-gate-transition.md §2)。 */
export function compileRightArmContract(raw: unknown): CompiledRightArmRegistry {
  const contract = record(raw, "V-model contract");
  if (contract.schema_version === VMODEL_CONTRACT_SCHEMA_V2) {
    return compileRightArmContractV2(contract);
  }
  if (contract.schema_version !== VMODEL_CONTRACT_SCHEMA_V1) {
    throw new Error(
      `V-model contract.schema_version must be ${VMODEL_CONTRACT_SCHEMA_V1} or ${VMODEL_CONTRACT_SCHEMA_V2}`,
    );
  }
  return compileRightArmContractV1(contract);
}
