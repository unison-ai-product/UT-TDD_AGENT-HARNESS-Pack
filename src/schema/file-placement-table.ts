import type {
  PlacementClass,
  TargetPlacementRow,
  TransitionalPlacementRow,
} from "./file-placement.ts";

const pathRow = (input: {
  id: string;
  cls: PlacementClass;
  target: string;
  source: string | null;
  keep?: readonly string[];
}): TargetPlacementRow => {
  const { id, cls: placementClass, target, source, keep } = input;
  return {
    id,
    placementClass,
    form: "path",
    target,
    source,
    ...(keep ? { keep } : {}),
  };
};
const layerRow = (input: {
  id: string;
  cls: PlacementClass;
  target: string;
  sourceDir: string;
  from: number;
  to: number;
}): TargetPlacementRow => {
  const { id, cls: placementClass, target, sourceDir, from: fromLayer, to: toLayer } = input;
  return {
    id,
    placementClass,
    form: "layer-files",
    target,
    sourceDir,
    fromLayer,
    toLayer,
  };
};

const TEST_DESIGN = "docs/test-design/harness/";
const VMODEL = "docs/templates/vmodel/";
const TPL_DESIGN = "product/parts/templates/design/";
const TPL_TEST = "product/parts/templates/test-design/";
const MIGRATION = "docs/governance/candidates/v4-roadmap/migration/";

/** 本番の移動表の置き場 (RP §4.1 の「置き場」)。TPR-020 の keep で動かない。 */
export const PRODUCTION_MOVE_TABLE_PATH = `${MIGRATION}issue2234-move-table-production.json`;

export const TARGET_PLACEMENT_ROWS: readonly TargetPlacementRow[] = Object.freeze([
  pathRow({ id: "TPR-001", cls: "parts", target: "product/parts/skills/", source: "skills/" }),
  layerRow({
    id: "TPR-002",
    cls: "parts",
    target: TPL_DESIGN,
    sourceDir: "docs/templates/design/",
    from: 6,
    to: 6,
  }),
  pathRow({
    id: "TPR-003",
    cls: "parts",
    target: "product/parts/templates/github/",
    source: "docs/templates/github/",
  }),
  pathRow({
    id: "TPR-004",
    cls: "parts",
    target: "product/parts/templates/prompts/",
    source: "docs/templates/prompts/",
  }),
  pathRow({
    id: "TPR-005",
    cls: "parts",
    target: "product/parts/templates/state/",
    source: "docs/templates/state/",
  }),
  pathRow({ id: "TPR-007", cls: "parts", target: "product/parts/adapters/claude/", source: null }),
  pathRow({ id: "TPR-008", cls: "parts", target: "product/parts/adapters/codex/", source: null }),
  pathRow({ id: "TPR-010", cls: "system", target: "product/README.md", source: "README.md" }),
  pathRow({ id: "TPR-011", cls: "system", target: "product/LICENSE", source: "LICENSE" }),
  pathRow({ id: "TPR-012", cls: "system", target: "product/NOTICE", source: "NOTICE" }),
  pathRow({ id: "TPR-013", cls: "system", target: "product/CHANGELOG.md", source: "CHANGELOG.md" }),
  pathRow({
    id: "TPR-014",
    cls: "system",
    target: "product/.node-version",
    source: ".node-version",
  }),
  pathRow({ id: "TPR-015", cls: "system", target: "product/kernel/", source: null }),
  pathRow({ id: "TPR-016", cls: "system", target: "product/engine/", source: null }),
  pathRow({ id: "TPR-017", cls: "system", target: "product/contracts/", source: null }),
  pathRow({
    id: "TPR-020",
    cls: "dev",
    target: "dev/docs/governance/",
    source: "docs/governance/",
    keep: [MIGRATION],
  }),
  pathRow({
    id: "TPR-021",
    cls: "dev",
    target: "dev/docs/design/harness/L0-planning/",
    source: "docs/design/harness/L0-planning/",
  }),
  pathRow({
    id: "TPR-022",
    cls: "dev",
    target: "dev/docs/design/harness/L1-requirements/",
    source: "docs/design/harness/L1-requirements/",
  }),
  pathRow({
    id: "TPR-023",
    cls: "dev",
    target: "dev/docs/design/harness/L2-screen/",
    source: "docs/design/harness/L2-screen/",
  }),
  pathRow({
    id: "TPR-024",
    cls: "dev",
    target: "dev/docs/design/harness/L3-functional/",
    source: "docs/design/harness/L3-functional/",
  }),
  pathRow({
    id: "TPR-025",
    cls: "dev",
    target: "dev/docs/design/harness/L4-basic-design/",
    source: "docs/design/harness/L4-basic-design/",
  }),
  pathRow({
    id: "TPR-026",
    cls: "dev",
    target: "dev/docs/design/harness/L5-detailed-design/",
    source: "docs/design/harness/L5-detailed-design/",
  }),
  pathRow({
    id: "TPR-027",
    cls: "dev",
    target: "dev/docs/design/harness/L6-function-design/",
    source: "docs/design/harness/L6-function-design/",
  }),
  layerRow({
    id: "TPR-030",
    cls: "dev",
    target: "dev/docs/test-design/harness/L7-unit/",
    sourceDir: TEST_DESIGN,
    from: 7,
    to: 7,
  }),
  layerRow({
    id: "TPR-031",
    cls: "dev",
    target: "dev/docs/test-design/harness/L9-integration/",
    sourceDir: TEST_DESIGN,
    from: 8,
    to: 9,
  }),
  layerRow({
    id: "TPR-032",
    cls: "dev",
    target: "dev/docs/test-design/harness/L10-system/",
    sourceDir: TEST_DESIGN,
    from: 9,
    to: 10,
  }),
  layerRow({
    id: "TPR-033",
    cls: "dev",
    target: "dev/docs/test-design/harness/L11-ux/",
    sourceDir: TEST_DESIGN,
    from: 10,
    to: 11,
  }),
  layerRow({
    id: "TPR-034",
    cls: "dev",
    target: "dev/docs/test-design/harness/L12-acceptance/",
    sourceDir: TEST_DESIGN,
    from: 11,
    to: 12,
  }),
  layerRow({
    id: "TPR-035",
    cls: "dev",
    target: "dev/docs/test-design/harness/L12-acceptance/",
    sourceDir: TEST_DESIGN,
    from: 12,
    to: 12,
  }),
  layerRow({
    id: "TPR-036",
    cls: "dev",
    target: "dev/docs/test-design/harness/L13-post-deploy/",
    sourceDir: TEST_DESIGN,
    from: 13,
    to: 13,
  }),
  layerRow({
    id: "TPR-037",
    cls: "dev",
    target: "dev/docs/test-design/harness/L14-operational/",
    sourceDir: TEST_DESIGN,
    from: 14,
    to: 14,
  }),
  pathRow({
    id: "TPR-038",
    cls: "dev",
    target: "dev/docs/test-design/harness/L8-as-built/",
    source: null,
  }),
  pathRow({
    id: "TPR-039",
    cls: "dev",
    target: "dev/docs/archive/plans/",
    source: "docs/archive/plans/",
  }),
  pathRow({ id: "TPR-040", cls: "dev", target: "dev/tests/", source: "tests/" }),
  pathRow({ id: "TPR-041", cls: "dev", target: "dev/scripts/", source: "scripts/" }),
  pathRow({
    id: "TPR-042",
    cls: "dev",
    target: "dev/vitest.config.ts",
    source: "vitest.config.ts",
  }),
  pathRow({ id: "TPR-043", cls: "dev", target: "dev/records/", source: null }),
  pathRow({ id: "TPR-044", cls: "dev", target: "dev/release/", source: null }),
  pathRow({ id: "TPR-045", cls: "dev", target: "dev/README.md", source: null }),
  pathRow({ id: "TPR-079", cls: "dev", target: "dev/docs/process/", source: "docs/process/" }),
  pathRow({ id: "TPR-050", cls: "tool-root", target: "package.json", source: "package.json" }),
  pathRow({
    id: "TPR-051",
    cls: "tool-root",
    target: "package-lock.json",
    source: "package-lock.json",
  }),
  pathRow({ id: "TPR-052", cls: "tool-root", target: "biome.json", source: "biome.json" }),
  pathRow({ id: "TPR-053", cls: "tool-root", target: ".gitignore", source: ".gitignore" }),
  pathRow({ id: "TPR-054", cls: "tool-root", target: ".gitattributes", source: ".gitattributes" }),
  pathRow({ id: "TPR-055", cls: "tool-root", target: ".editorconfig", source: ".editorconfig" }),
  pathRow({ id: "TPR-056", cls: "tool-root", target: "SECURITY.md", source: "SECURITY.md" }),
  ...[0, 1, 2, 3, 4, 5, 6].map((n) =>
    layerRow({
      id: `TPR-06${n}`,
      cls: "parts",
      target: TPL_DESIGN,
      sourceDir: VMODEL,
      from: n,
      to: n,
    }),
  ),
  layerRow({ id: "TPR-067", cls: "parts", target: TPL_TEST, sourceDir: VMODEL, from: 7, to: 7 }),
  layerRow({ id: "TPR-068", cls: "parts", target: TPL_TEST, sourceDir: VMODEL, from: 8, to: 9 }),
  layerRow({ id: "TPR-069", cls: "parts", target: TPL_TEST, sourceDir: VMODEL, from: 9, to: 10 }),
  layerRow({ id: "TPR-070", cls: "parts", target: TPL_TEST, sourceDir: VMODEL, from: 10, to: 11 }),
  layerRow({ id: "TPR-071", cls: "parts", target: TPL_TEST, sourceDir: VMODEL, from: 11, to: 12 }),
  layerRow({ id: "TPR-072", cls: "parts", target: TPL_TEST, sourceDir: VMODEL, from: 12, to: 12 }),
  layerRow({ id: "TPR-073", cls: "parts", target: TPL_TEST, sourceDir: VMODEL, from: 13, to: 13 }),
  layerRow({ id: "TPR-074", cls: "parts", target: TPL_TEST, sourceDir: VMODEL, from: 14, to: 14 }),
  pathRow({
    id: "TPR-076",
    cls: "parts",
    target: "product/parts/templates/optional/",
    source: `${VMODEL}optional/`,
  }),
  pathRow({
    id: "TPR-077",
    cls: "parts",
    target: "product/parts/templates/review-examples/",
    source: `${VMODEL}review-examples/`,
  }),
  pathRow({
    id: "TPR-078",
    cls: "parts",
    target: "product/parts/templates/README.md",
    source: `${VMODEL}README.md`,
  }),
]);

/** 本番の表に入れない行 (L6 §3 の「入れない」)。その移動元は経過措置の行になる。 */
const NOT_IN_PRODUCTION = new Set(["TPR-010", "TPR-011", "TPR-012", "TPR-013", "TPR-014"]);

export const PRODUCTION_ROW_IDS: readonly string[] = Object.freeze(
  TARGET_PLACEMENT_ROWS.map((row) => row.id).filter((id) => !NOT_IN_PRODUCTION.has(id)),
);

const SRC_OWNER = 2420;
const ROWS_OWNER = 2412;
const trn = (input: {
  id: string;
  path: string;
  reason: string;
  ownerIssue?: number;
}): TransitionalPlacementRow => ({
  id: input.id,
  path: input.path,
  ownerIssue: input.ownerIssue ?? ROWS_OWNER,
  reason: input.reason,
});

export const TRANSITIONAL_PLACEMENT_ROWS: readonly TransitionalPlacementRow[] = Object.freeze([
  trn({
    id: "TRN-001",
    path: "src/",
    reason: "O-01: component から帯への対応が未定",
    ownerIssue: SRC_OWNER,
  }),
  trn({ id: "TRN-002", path: MIGRATION, reason: "TPR-020 の keep: 移動表の置き場 (RP §4.1)" }),
  trn({ id: "TRN-003", path: "docs/adr/", reason: "O-02" }),
  trn({ id: "TRN-004", path: "docs/archive/governance/", reason: "O-03" }),
  trn({ id: "TRN-005", path: "docs/archive/memory-legacy-2026-09/", reason: "O-03" }),
  trn({ id: "TRN-006", path: "docs/archive/v4-roadmap-pre-20261113/", reason: "O-03" }),
  trn({ id: "TRN-007", path: "docs/archive/ut-tdd-agent-harness-concept_v2.1.md", reason: "O-03" }),
  trn({ id: "TRN-008", path: "docs/archive/ut-tdd-agent-harness-concept_v3.0.md", reason: "O-03" }),
  trn({
    id: "TRN-009",
    path: "docs/archive/ut-tdd-agent-harness-requirements_v1.0.md",
    reason: "O-03",
  }),
  trn({
    id: "TRN-010",
    path: "docs/archive/ut-tdd-agent-harness-requirements_v1.1.md",
    reason: "O-03",
  }),
  trn({ id: "TRN-011", path: "docs/templates/adapter/", reason: "O-05" }),
  trn({ id: "TRN-012", path: "docs/templates/ops-controls/", reason: "O-06" }),
  trn({
    id: "TRN-013",
    path: `${TEST_DESIGN}proposal-document-coverage-routing.md`,
    reason: "O-07",
  }),
  trn({
    id: "TRN-014",
    path: `${TEST_DESIGN}resource-kernel-fixture-manifest.yaml`,
    reason: "O-07",
  }),
  trn({ id: "TRN-015", path: "docs/design/harness/L10-ux/", reason: "O-08" }),
  trn({ id: "TRN-017", path: "docs/memory/", reason: "O-10" }),
  trn({ id: "TRN-018", path: "docs/handover/", reason: "O-10" }),
  trn({ id: "TRN-019", path: "docs/migration/", reason: "O-10" }),
  trn({ id: "TRN-020", path: "docs/reference/", reason: "O-10" }),
  trn({ id: "TRN-021", path: "docs/research/", reason: "O-10" }),
  trn({ id: "TRN-022", path: "docs/feedback-log.md", reason: "O-10" }),
  trn({ id: "TRN-023", path: "docs/improvement-backlog.md", reason: "O-10" }),
  trn({ id: "TRN-024", path: "tsconfig.json", reason: "O-11" }),
  trn({ id: "TRN-025", path: "tsconfig.node.json", reason: "O-11" }),
  trn({ id: "TRN-026", path: "README.md", reason: "O-12: TPR-010 は本番に入れない" }),
  trn({ id: "TRN-027", path: "LICENSE", reason: "O-12: TPR-011 は本番に入れない" }),
  trn({ id: "TRN-028", path: "NOTICE", reason: "O-12: TPR-012 は本番に入れない" }),
  trn({ id: "TRN-029", path: "CHANGELOG.md", reason: "O-12: TPR-013 は本番に入れない" }),
  trn({ id: "TRN-030", path: ".node-version", reason: "O-12: TPR-014 は本番に入れない" }),
  trn({ id: "TRN-031", path: ".jscpd.json", reason: "O-13" }),
  trn({ id: "TRN-032", path: "ut-tdd.project.json", reason: "O-13" }),
  trn({ id: "TRN-033", path: "ut-tdd.product.json", reason: "O-13" }),
]);
