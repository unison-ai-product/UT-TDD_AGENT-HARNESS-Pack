import {
  loadCompiledRightArmRegistry,
  VMODEL_CONTRACT_PATH,
} from "../../src/vmodel-contract/adapters/yaml-contract-loader.ts";
import type { CompiledVerificationObligation } from "../../src/vmodel-contract/application/contract-compiler.ts";
import { readPlaced } from "./placed-repo-path.ts";

/**
 * ケース ID の接頭辞 (`IT-` など) を受け持つ契約の obligation。gate の番号は層番号の振り直し
 * (layer-gate-transition.md §2) で変わるので、test は番号を固定せず、契約の割り当てから引く (#2868)。
 * 旧 G11 の `UAT-` は、切替後は別の gate の `legacyObligations` に入る。ちょうど 1 件でなければ失敗させる。
 */
export function rightArmObligation(caseIdPrefix: string): CompiledVerificationObligation {
  const repositoryRoot = process.cwd();
  const contract = readPlaced(repositoryRoot, VMODEL_CONTRACT_PATH);
  const found = loadCompiledRightArmRegistry(repositoryRoot, contract).obligations.filter((entry) =>
    [entry, ...(entry.legacyObligations ?? [])].some((item) => item.caseIdPrefix === caseIdPrefix),
  );
  const [obligation] = found;
  if (!obligation || found.length !== 1)
    throw new Error(`expected one obligation for ${caseIdPrefix}, found ${found.length}`);
  return obligation;
}

export const rightArmGate = (caseIdPrefix: string): string => rightArmObligation(caseIdPrefix).gate;
