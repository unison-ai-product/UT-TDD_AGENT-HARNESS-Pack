import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import YAML from "yaml";
import { VMODEL_CONTRACT_PATH } from "../../src/vmodel-contract/adapters/yaml-contract-loader.ts";
import type { RightLungContract } from "./right-lung-v2-fixture.ts";

/** 導入先に、`IT-` を受け持つ行だけを変えた契約を置き、その行の gate を返す (番号は v1 と v2 で違う)。 */
export function writeIntegrationOverride(
  root: string,
  contract: RightLungContract,
  fields: Record<string, string> = {},
): string {
  const row = contract.layers.find((entry) => entry.case_id_prefix === "IT-");
  if (!row) throw new Error("contract fixture has no integration row");
  Object.assign(row, fields);
  const path = join(root, VMODEL_CONTRACT_PATH);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, YAML.stringify(contract), "utf8");
  return String(row.gate);
}
