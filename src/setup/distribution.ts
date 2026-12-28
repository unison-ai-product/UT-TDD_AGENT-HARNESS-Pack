import { withoutHookCompat } from "../git/logical-root-placement.ts";
import { PRODUCTION_ROW_IDS, TARGET_PLACEMENT_ROWS } from "../schema/file-placement.ts";
import {
  AUTHORING_TEMPLATE_ARTIFACT_PATHS,
  AUTHORING_TEMPLATE_INVENTORY,
  type AuthoringTemplateInventoryEntry,
  authoringArtifactPath,
  authoringSourcePath,
  validateAuthoringTemplateInventory,
} from "./authoring-template-inventory.ts";
import { CLEAN_ALLOW_FILES } from "./clean-allow-files.ts";
import { DEFAULT_PACK_REPO } from "./distribution-constants.ts";
import { createPackSourceMappingResolver } from "./pack-build-inputs.ts";
import { COMMON_FILES } from "./templates.ts";

export type { ConsumerReadinessPlan } from "./build-consumer-readiness-plan.ts";
export { buildConsumerReadinessPlan } from "./build-consumer-readiness-plan.ts";

export interface CleanDistributionPlan {
  ok: boolean;
  channel: "clean-repo-plus-tarball";
  sourceTag: string;
  cleanRepo: string;
  artifactPaths: string[];
  excludedPaths: string[];
  missingRequired: string[];
  denylistViolations: string[];
  authoringInventory: {
    ok: boolean;
    missingFamilies: string[];
    duplicateFamilies: string[];
    unknownFamilies: string[];
    duplicateArtifactPaths: string[];
    missingArtifactPaths: string[];
  };
  releaseIntegrity: {
    required: boolean;
    artifacts: string[];
  };
}

export interface PackSyncPlan {
  ok: boolean;
  mode: "non-destructive-sync-plan";
  cleanRepo: string;
  sourceTag: string;
  branch: string;
  stagingDir: string;
  artifactCount: number;
  excludedCount: number;
  missingRequired: string[];
  denylistViolations: string[];
  copyPlan: { sourcePath: string; artifactPath: string }[];
  commands: string[];
  checks: string[];
  publishRequiresPoApproval: true;
  destructiveRemoteMutation: false;
}

export { DEFAULT_PACK_REPO } from "./distribution-constants.ts";

const PRODUCTION_ROWS = new Set(PRODUCTION_ROW_IDS);

export { releaseArtifactFileNames, releaseArtifactStem } from "../github/release-artifact-names.ts";

const CLEAN_REQUIRED_PATHS = [
  "README.md",
  "LICENSE",
  "NOTICE",
  "package.json",
  ".node-version",
  "docs/governance/oracle-test-trace-baseline.json",
  "docs/governance/bun-debt-allowlist.json",
  "src/cli.ts",
  "src/setup/index.ts",
  ...COMMON_FILES.filter((entry) => entry.template.startsWith("adapter/")).map(
    (entry) => `docs/templates/${entry.template}`,
  ),
];
const CLEAN_DENY_PREFIXES = [
  ".ut-tdd/",
  "docs/plans/",
  "docs/design/harness/",
  "docs/test-design/",
  "docs/handover/",
  "docs/archive/",
  "src/web/",
  "vendor/",
  "legacy local state/",
];
const CLEAN_DENY_FILES = new Set([
  "docs/governance/conditional-backfill-decision-audit-2026-06-22.md",
  "docs/governance/forward-convergence-legacy-debt-audit.md",
  "docs/governance/reverse-fullback-backprop-audit-2026-06-22.md",
  "docs/governance/runtime-parity-l0-l3-design-audit-2026-06-02.md",
  "docs/governance/ut-tdd-agent-harness-extraction-plan_v0.1.md",
]);
const CLEAN_DENY_PATTERNS = [
  /^docs\/governance\/.*-audit(?:-|\.md$)/i,
  /^docs\/governance\/.*legacy-debt.*\.md$/i,
  /^docs\/governance\/.*runtime-parity.*\.md$/i,
  /^docs\/governance\/.*extraction-plan.*\.md$/i,
];
const CLEAN_ALLOW_PREFIXES = [
  "docs/process/",
  "docs/reference/",
  "docs/skills/",
  "docs/templates/adapter/",
  "docs/templates/github/",
  "scripts/",
  "skills/",
  "src/",
  "tests/",
];

function normalizeDistributionPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\/+/, "");
}

function isDeniedCleanPath(path: string): boolean {
  const p = normalizeDistributionPath(path);
  return (
    CLEAN_DENY_FILES.has(p) ||
    CLEAN_DENY_PATTERNS.some((pattern) => pattern.test(p)) ||
    CLEAN_DENY_PREFIXES.some((prefix) => p === prefix.slice(0, -1) || p.startsWith(prefix))
  );
}

function isAllowedCleanPath(
  path: string,
  inventory: readonly AuthoringTemplateInventoryEntry[] = AUTHORING_TEMPLATE_INVENTORY,
): boolean {
  const p = normalizeDistributionPath(path);
  if (CLEAN_ALLOW_FILES.has(p)) return true;
  return (
    CLEAN_ALLOW_PREFIXES.some((prefix) => p.startsWith(prefix)) ||
    authoringArtifactPath(p, inventory) !== null ||
    authoringSourcePath(p, inventory) !== null
  );
}

export function cleanDistributionArtifactPath(
  path: string,
  inventory: readonly AuthoringTemplateInventoryEntry[] = AUTHORING_TEMPLATE_INVENTORY,
): string {
  const p = canonicalPackPathForSource(normalizeDistributionPath(path), inventory);
  const authoring = authoringArtifactPath(p, inventory);
  if (authoring !== null) return authoring;
  if (p.startsWith("docs/skills/")) return `skills/${p.slice("docs/skills/".length)}`;
  return p;
}

function canonicalPackPathForSource(
  sourcePath: string,
  inventory: readonly AuthoringTemplateInventoryEntry[],
): string {
  const source = normalizeDistributionPath(sourcePath);
  const candidates = new Set([source]);
  for (const row of TARGET_PLACEMENT_ROWS) {
    if (!PRODUCTION_ROWS.has(row.id)) continue;
    if (row.form === "layer-files") {
      if (!source.startsWith(row.target)) continue;
      const name = source.slice(row.target.length);
      const to = `L${row.toLayer}-`;
      if (name.includes("/") || !name.startsWith(to)) continue;
      candidates.add(`${row.sourceDir}L${row.fromLayer}-${name.slice(to.length)}`);
      continue;
    }
    if (row.source === null || row.source === row.target) continue;
    if (row.target.endsWith("/")) {
      if (source.startsWith(row.target))
        candidates.add(`${row.source}${source.slice(row.target.length)}`);
    } else if (source === row.target) {
      candidates.add(row.source);
    }
  }
  // Reverse only into names that could actually be Pack outputs. Several moved dev/test-design
  // source paths can share a target layer name, but those paths are all excluded from the Pack;
  // they must not make an otherwise valid clean projection ambiguous.
  const packCandidates = [...candidates].filter((candidate) =>
    isAllowedCleanPath(candidate, inventory),
  );
  if (packCandidates.length > 1) throw new Error(`ambiguous Pack path projection: ${source}`);
  return packCandidates[0] ?? source;
}

export const cleanDistributionSourcePath = (
  artifactPath: string,
  sourcePaths: Iterable<string>,
  inventory: readonly AuthoringTemplateInventoryEntry[] = AUTHORING_TEMPLATE_INVENTORY,
): string => cleanDistributionSourceResolver(sourcePaths, inventory)(artifactPath);

/** Same resolution as cleanDistributionSourcePath; normalizes the source set once per loop (#1956). */
export function cleanDistributionSourceResolver(
  sourcePaths: Iterable<string>,
  inventory: readonly AuthoringTemplateInventoryEntry[] = AUTHORING_TEMPLATE_INVENTORY,
): (artifactPath: string) => string {
  const normalizedSources = withoutHookCompat([
    ...new Set([...sourcePaths].map(normalizeDistributionPath)),
  ]);
  const sources = new Set(normalizedSources);
  const sourceMapping = createPackSourceMappingResolver({ treePaths: normalizedSources });
  const resolveSource = (c1Name: string): string | null => {
    const selection = sourceMapping.resolve([normalizeDistributionPath(c1Name)]);
    if (selection.ok) return selection.mappings[0]?.sourcePath ?? null;
    if (selection.reasons.some((reason) => reason.code === "pack_build_input_mapping_duplicate"))
      throw new Error(`ambiguous Pack source mapping: ${c1Name}`);
    return null;
  };
  return (artifactPath) => {
    const artifact = normalizeDistributionPath(artifactPath);
    const authoring = authoringSourcePath(artifact, inventory);
    const candidates = [
      ...(artifact === ".github/workflows/harness-check.yml"
        ? ["docs/templates/github/common/pack-harness-check.yml"]
        : []),
      // In an existing Pack checkout an artifact may also be the source. Preserve that priority.
      ...(sources.has(artifact) ? [artifact] : []),
      ...(authoring !== null ? [authoring] : []),
      ...(!artifact.startsWith("skills/")
        ? []
        : [`docs/skills/${artifact.slice("skills/".length)}`]),
      artifact,
    ];
    for (const candidate of [...new Set(candidates)]) {
      const sourcePath = resolveSource(candidate);
      if (sourcePath !== null) return sourcePath;
    }
    return candidates[0] ?? artifact;
  };
}

// Clean Pack excludes source-only governance docs, so its default `test` script
// must stay on this distributable smoke suite instead of raw `vitest run`.
export const PACK_SAFE_TEST_SCRIPT =
  "node scripts/run-vitest-snapshot.ts tests/setup.test.ts tests/distribution-acceptance.test.ts tests/skill-recommend.test.ts tests/skill-scaffold.test.ts tests/dependency-drift.test.ts tests/readability.test.ts tests/toolchain-pin.test.ts --reporter=dot";

// Source repo's package.json points at the source development repo (issue #83);
// the clean Pack artifact must keep pointing at the public Pack repo instead.
export const PACK_REPOSITORY_URL =
  "git+https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS-Pack.git";

export function transformCleanDistributionArtifact(artifactPath: string, content: string): string {
  const artifact = normalizeDistributionPath(artifactPath);
  if (artifact !== "package.json") return content;
  const parsed = JSON.parse(content) as {
    scripts?: Record<string, string>;
    [key: string]: unknown;
  };
  const scripts = { ...(parsed.scripts ?? {}) };
  scripts["test:source"] ??= scripts.test ?? "vitest run";
  scripts["test:pack"] = PACK_SAFE_TEST_SCRIPT;
  scripts.test = "npm run test:pack";
  // PLAN-L7-522 §2.1.1: source の build script remains the rollback route, but
  // generated consumers must not retain a reachable non-Node build path.
  delete scripts.build;
  const utTdd = {
    ...((parsed.utTdd as Record<string, unknown> | undefined) ?? {}),
    artifactProfile: "pack",
  };
  const repository = { type: "git", url: PACK_REPOSITORY_URL };
  return `${JSON.stringify({ ...parsed, scripts, utTdd, repository }, null, 2)}\n`;
}

function shellQuotePath(path: string): string {
  return `"${path.replace(/(["\\$`])/g, "\\$1")}"`;
}

export function gitAddPathspecCommands(
  repoDir: string,
  artifactPaths: readonly string[],
  removedPaths: readonly string[] = [],
): string[] {
  const commands: string[] = [];
  const chunkSize = 80;
  const addCommands = (verb: string, paths: readonly string[]): void => {
    for (let i = 0; i < paths.length; i += chunkSize) {
      const chunk = paths
        .slice(i, i + chunkSize)
        .map(shellQuotePath)
        .join(" ");
      commands.push(`git -C ${repoDir} ${verb} -- ${chunk}`);
    }
  };
  addCommands("add", artifactPaths);
  addCommands("rm --ignore-unmatch", removedPaths);
  return commands;
}

export function buildCleanDistributionPlan(input: {
  paths: readonly string[];
  sourceTag?: string;
  cleanRepo?: string;
  authoringInventory?: readonly AuthoringTemplateInventoryEntry[];
}): CleanDistributionPlan {
  const sourceTag = input.sourceTag ?? "unreleased";
  const cleanRepo = input.cleanRepo ?? DEFAULT_PACK_REPO;
  const inventory = input.authoringInventory ?? AUTHORING_TEMPLATE_INVENTORY;
  const inventoryResult = validateAuthoringTemplateInventory(inventory);
  const sourcePaths = [
    ...withoutHookCompat([...new Set(input.paths.map(normalizeDistributionPath))]),
  ].sort();
  const normalized = [
    ...new Set(sourcePaths.map((path) => canonicalPackPathForSource(path, inventory))),
  ].sort();
  const includedSourcePaths = normalized.filter((path) => isAllowedCleanPath(path, inventory));
  // Projection must be resolved before the output deny fence: the team source is intentionally
  // under .ut-tdd, but its destination is a normal docs/templates artifact.
  const artifactPaths = [
    ...new Set(
      includedSourcePaths
        .map((path) => cleanDistributionArtifactPath(path, inventory))
        .filter((path) => !isDeniedCleanPath(path)),
    ),
  ].sort();
  // D-2 fail-close (PLAN-L7-413 followup): violation は **最終出荷集合 (artifactPaths)** を
  // deny で監視する。include filter の退行や remap の denied 空間衝突で denied path が
  // 出荷側に達したときのみ fire する出力ガード。denied な入力 path 自体は通常の除外
  // (excludedPaths) — 全 denied 入力を fail にすると full repo walk (.ut-tdd/ 等常在) と
  // 意図的 carve-out (src/web/ は tracked .gitkeep を持つ) で plan が恒常 blocked になる
  // (PR #42 の過剰 fail-close、cli-surface 実 repo 回帰で検出)。「denied 入力が出荷されない」
  // 側の fence は dev/tests/distribution-acceptance.test.ts の D-2 テストが固定する。
  const denylistViolations = artifactPaths.filter(isDeniedCleanPath);
  const artifactSet = new Set(artifactPaths);
  const missingRequired = [...CLEAN_REQUIRED_PATHS, ...AUTHORING_TEMPLATE_ARTIFACT_PATHS].filter(
    (path, index, required) => required.indexOf(path) === index && !artifactSet.has(path),
  );
  const includedSourceSet = new Set(includedSourcePaths);
  // A path can pass the source allowlist and still be removed by the output deny fence
  // (for example the tracked `src/web/` carve-out). Report that source as excluded too;
  // otherwise callers see neither an artifact nor an exclusion for a denied input.
  const excludedPaths = sourcePaths.filter((sourcePath) => {
    const path = canonicalPackPathForSource(sourcePath, inventory);
    return (
      !includedSourceSet.has(path) ||
      isDeniedCleanPath(cleanDistributionArtifactPath(path, inventory))
    );
  });
  const authoringInventory = {
    ok: inventoryResult.ok,
    missingFamilies: [...inventoryResult.missingFamilies],
    duplicateFamilies: [...inventoryResult.duplicateFamilies],
    unknownFamilies: [...inventoryResult.unknownFamilies],
    duplicateArtifactPaths: [...inventoryResult.duplicateArtifactPaths],
    missingArtifactPaths: [...inventoryResult.missingArtifactPaths],
  };
  return {
    ok: inventoryResult.ok && missingRequired.length === 0 && denylistViolations.length === 0,
    channel: "clean-repo-plus-tarball",
    sourceTag,
    cleanRepo,
    artifactPaths,
    excludedPaths,
    missingRequired,
    denylistViolations,
    authoringInventory,
    releaseIntegrity: {
      required: true,
      artifacts: [`${sourceTag}.tar.gz`, `${sourceTag}.tar.gz.sha256`],
    },
  };
}

export function buildPackSyncPlan(input: {
  exportPlan: CleanDistributionPlan;
  sourcePaths: string[];
  stagingDir: string;
  branch?: string;
}): PackSyncPlan {
  const branch = input.branch ?? "main";
  const sourcePathOf = cleanDistributionSourceResolver(input.sourcePaths);
  const copyPlan = input.exportPlan.artifactPaths.map((artifactPath) => ({
    sourcePath: sourcePathOf(artifactPath),
    artifactPath,
  }));
  return {
    ok: input.exportPlan.ok,
    mode: "non-destructive-sync-plan",
    cleanRepo: input.exportPlan.cleanRepo,
    sourceTag: input.exportPlan.sourceTag,
    branch,
    stagingDir: input.stagingDir,
    artifactCount: input.exportPlan.artifactPaths.length,
    excludedCount: input.exportPlan.excludedPaths.length,
    missingRequired: input.exportPlan.missingRequired,
    denylistViolations: input.exportPlan.denylistViolations,
    copyPlan,
    commands: [
      `git clone https://github.com/${input.exportPlan.cleanRepo}.git ${input.stagingDir}`,
      `git -C ${input.stagingDir} switch ${branch}`,
      "copy only copyPlan.sourcePath files from source repo to copyPlan.artifactPath in the staging repo",
      `git -C ${input.stagingDir} status --short`,
      ...gitAddPathspecCommands(input.stagingDir, input.exportPlan.artifactPaths),
      `git -C ${input.stagingDir} commit -m "chore: sync clean pack ${input.exportPlan.sourceTag}"`,
      `git -C ${input.stagingDir} tag -a ${input.exportPlan.sourceTag} -m "${input.exportPlan.sourceTag}"`,
      `git -C ${input.stagingDir} push origin ${branch} --follow-tags`,
    ],
    checks: [
      "denylistViolations.length === 0",
      "missingRequired.length === 0",
      "git status --short shows only intended clean Pack files",
      "Pack CI passes before release publication",
      "tarball and GitHub release publication remain separate human-approved operations",
    ],
    publishRequiresPoApproval: true,
    destructiveRemoteMutation: false,
  };
}
