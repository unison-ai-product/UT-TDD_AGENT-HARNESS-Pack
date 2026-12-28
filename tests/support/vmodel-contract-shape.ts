import { statSync } from "node:fs";
import { join } from "node:path";
import { logicalDocFile } from "../../src/shared/logical-scan.ts";

/** U-VMSRC-006 が読む、契約の相互参照の例外の形。 */
export interface PairExceptionWorkflow {
  pair_reciprocity_exceptions: string[];
  pair_reciprocity_exception_contracts: Array<{
    layer: string;
    reason: string;
    allowed_pair_layers: string[];
  }>;
}

/** いまの配置の文書の根。契約の実在する側から求める (移動前は docs/、移動後は dev/docs/)。 */
export function placedDocsRoot(repoRoot: string): string {
  const contract = logicalDocFile(repoRoot, "dev/docs/process/vmodel-contract.yaml") ?? "";
  return contract.slice(0, contract.indexOf("process/"));
}

/**
 * 配置の根の下にあり、実在する通常の file と一致する path だけを認める (ディレクトリは認めない)。もう一方の配置の書き方は認めない。
 * 空・`.`・`..` の要素と逆斜線は、根の外を指せるので拒否する。
 */
export function isPlacedDoc(
  repoRoot: string,
  path: string,
  docsRoot: string = placedDocsRoot(repoRoot),
): boolean {
  const irregular =
    path.includes("\\") || path.split("/").some((part) => ["", ".", ".."].includes(part));
  return (
    docsRoot !== "" &&
    !irregular &&
    path.startsWith(docsRoot) &&
    logicalDocFile(repoRoot, path) === path &&
    statSync(join(repoRoot, path)).isFile()
  );
}
