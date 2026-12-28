import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveUniqueDualRootDoc } from "../shared/dual-root-docs.ts";

export type OracleBaselineAssetRead =
  | { ok: true; value: string | null }
  | { ok: false; reason: "authority_read_failed" };

/**
 * 実行中の code が属する tree (source checkout か Pack) の baseline を読む。Pack には配布名で入るので、
 * 配布名と移動先のうち実在する 1 か所を読む (gate-asset-override-placement.md §2 の 4 と同じ)。
 * 両方にあれば authority_read_failed、どちらにも無ければ null。
 */
export function readOracleBaselineAsset(assetRoot: string, path: string): OracleBaselineAssetRead {
  try {
    const placed = resolveUniqueDualRootDoc(assetRoot, path);
    if (placed === null) return { ok: true, value: null };
    return { ok: true, value: readFileSync(resolve(assetRoot, placed), "utf8") };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
      return { ok: true, value: null };
    return { ok: false, reason: "authority_read_failed" };
  }
}
