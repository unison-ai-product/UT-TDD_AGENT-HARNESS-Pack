import { PRODUCTION_ROW_IDS, TARGET_PLACEMENT_ROWS } from "../../src/schema/file-placement.ts";
import type { PackBuildInputMapping } from "../../src/setup/pack-build-inputs.ts";

// This fixture is intentionally independent of selectPackBuildInputs and the runtime asset list.
const FIXTURE_VMODEL_C1_NAMES = [
  "README.md",
  "L0-charter.md",
  "L1-requirements.md",
  "L2-screen-list.md",
  "L3-functional-requirements.md",
  "L4-data.md",
  "L4-architecture.md",
  "L4-external-if.md",
  "L4-function.md",
  "L4-ui-standard.md",
  "L4-security.md",
  "L5-physical-data.md",
  "L5-module-decomposition.md",
  "L6-function-spec.md",
  "L7-unit-test-design.md",
  "L8-integration-test-design.md", // v3.1 の番号の C1 名 (Pack の契約で固定)
  "L9-system-test-design.md", // v3.1 の番号の C1 名 (Pack の契約で固定)
  "L10-ux-validation.md", // v3.1 の番号の C1 名 (Pack の契約で固定)
  "L11-trace-uat.md", // v3.1 の番号の C1 名 (Pack の契約で固定)
  "L12-acceptance-test-design.md",
  "L13-production-observation.md",
  "L14-operational-test-design.md",
  "optional/012-test-plan.md",
  "optional/013-migration-plan.md",
  "optional/014-issue-risk-decision-log.md",
  "optional/015-development-standards.md",
  "optional/016-batch-design.md",
  "optional/017-design-index-definitions.md",
  "optional/019-workflow-definition.md",
  "optional/020-metrics-kpi-design.md",
  "optional/025-network-design.md",
  "optional/026-server-infrastructure-design.md",
  "optional/030-glossary-data-dictionary.md",
  "optional/033-traceability-id-conventions.md",
  "optional/035-reliability-dr-bcp-design.md",
  "optional/036-privacy-design.md",
  "optional/038-ci-cd-pipeline-design.md",
  "optional/044-deliverable-index-map.md",
  "optional/045-directory-structure-design.md",
  "optional/046-seo-public-page-design.md",
  "optional/047-support-escalation-design.md",
  "optional/048-user-documentation-design.md",
  "optional/049-ai-output-verification-design.md",
  "optional/050-stop-resume-execution-log-design.md",
  "optional/052-documentation-policy-tailoring.md",
  "optional/053-poc-verification-design.md",
  "optional/096-design-principles-seven-pillars.md",
  "optional/108-refactoring-design.md",
  "optional/109-qa-quality-checklist.md",
] as const;

const FIXTURE_FIXED_BUILD_INPUTS = [
  "docs/governance/node-toolchain-provenance.json",
  "tsconfig.node.json",
  "docs/governance/vmodel-document-catalog.md",
] as const;
export const FIXTURE_PACK_BUILD_INPUT_C1_NAMES = [
  ...FIXTURE_FIXED_BUILD_INPUTS,
  ...FIXTURE_VMODEL_C1_NAMES.map((path) => `docs/templates/vmodel/${path}`),
].sort();
const FIXTURE_SELECTED_PLACEMENT_IDS = new Set(PRODUCTION_ROW_IDS);

function fixtureMappings(tree: ReadonlySet<string> | undefined): PackBuildInputMapping[] {
  return FIXTURE_PACK_BUILD_INPUT_C1_NAMES.map((c1Name) => {
    const candidates = new Set([c1Name]);
    for (const row of TARGET_PLACEMENT_ROWS) {
      if (!FIXTURE_SELECTED_PLACEMENT_IDS.has(row.id)) continue;
      if (row.form === "layer-files") {
        if (!c1Name.startsWith(row.sourceDir)) continue;
        const name = c1Name.slice(row.sourceDir.length);
        const from = `L${row.fromLayer}-`;
        if (!name.includes("/") && name.startsWith(from))
          candidates.add(`${row.target}L${row.toLayer}-${name.slice(from.length)}`);
        continue;
      }
      if (row.source === null || row.source === row.target) continue;
      if ((row.keep ?? []).some((keep) => c1Name === keep.slice(0, -1) || c1Name.startsWith(keep)))
        continue;
      if (row.source.endsWith("/")) {
        if (c1Name.startsWith(row.source))
          candidates.add(`${row.target}${c1Name.slice(row.source.length)}`);
      } else if (c1Name === row.source) {
        candidates.add(row.target);
      }
    }
    if (!tree) {
      const targets = [...candidates].filter((path) => path !== c1Name);
      if (targets.length > 1) throw new Error(`ambiguous placement for ${c1Name}`);
      return { c1Name, sourcePath: targets[0] ?? c1Name };
    }
    const present = [...candidates].filter((candidate) => tree.has(candidate));
    if (present.length !== 1)
      throw new Error(`fixture expected one source for ${c1Name}: ${JSON.stringify(present)}`);
    return { c1Name, sourcePath: present[0] as string };
  });
}

export function fixtureBuildInputMappings(sourcePaths: readonly string[]): PackBuildInputMapping[] {
  return fixtureMappings(new Set(sourcePaths));
}

export function projectedBuildInputMappings(): PackBuildInputMapping[] {
  return fixtureMappings(undefined);
}
