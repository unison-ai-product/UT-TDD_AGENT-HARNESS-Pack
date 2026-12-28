import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GitAuthoringProvenance } from "../../src/disposition/adapters/git-authoring-provenance.ts";
import { buildTrackedTargetRegistry } from "../../src/disposition/adapters/tracked-target-registry.ts";
import { loadTrackedCatalogInput } from "../../src/disposition/adapters/tracked-vmodel-loader.ts";
import { resolveCanonicalTarget } from "../../src/disposition/domain/target-resolver.ts";
import { dualRootDirs, resolveUniqueDualRootDoc } from "../../src/shared/dual-root-docs.ts";

const paths = [
  "dev/docs/governance/vmodel-source-manifest.md",
  "dev/docs/governance/vmodel-document-disposition-catalog.md",
  "dev/docs/governance/vmodel-semantic-item-catalog.md",
  "dev/docs/governance/vmodel-source-target-edges.md",
  "dev/docs/governance/vmodel-item-target-ledger.md",
].map((path) => dualRootDirs(path)[0]);

/** 論理名の正本の、実際の置き場 (移動の前後で 1 つ)。 */
const placed = (path: string) => resolveUniqueDualRootDoc(process.cwd(), path) ?? path;

describe("tracked target registry", () => {
  it("resolves every authored source target against tracked canonical assets", () => {
    const bundle = Object.fromEntries(paths.map((path) => [path, readFileSync(placed(path))]));
    const receipts = new GitAuthoringProvenance(process.cwd())
      .receipts(paths.map(placed))
      .map((receipt, index) => ({ ...receipt, path: paths[index] as string }));
    const input = loadTrackedCatalogInput(bundle, receipts);
    const families = input.sourceTargetEdges
      .filter((edge) => edge.targetType === "artifact_family")
      .map((edge) => edge.targetRef);
    const registry = buildTrackedTargetRegistry(process.cwd(), families);
    const failures = input.sourceTargetEdges.flatMap((edge) => {
      const result = resolveCanonicalTarget(
        { kind: edge.targetType, ref: edge.targetRef },
        registry,
      );
      return result.ok ? [] : [{ edge: edge.edgeId, findings: result.findings }];
    });
    expect(failures).toEqual([]);
    expect(
      createHash("sha256")
        .update(JSON.stringify(input.sourceTargetEdges.map((edge) => edge.edgeId)))
        .digest("hex"),
    ).toMatch(/^[a-f0-9]{64}$/);
  });
});
