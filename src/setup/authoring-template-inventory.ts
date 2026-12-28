/**
 * Clean Pack で authoring に必要なテンプレート集合の唯一の正本。
 *
 * sourcePrefix の family は配下の tracked file を同じ相対名で出力する。
 * sourcePath の family は、固定 destination へ 1 件だけ projection する。
 * .ut-tdd 全体を配布 allowlist にしてはいけない (team 定義の projection は #1119 群4 で退役)。
 */
export const AUTHORING_TEMPLATE_INVENTORY = Object.freeze([
  Object.freeze({
    family: "state",
    sourcePrefix: "docs/templates/state/",
    artifactPrefix: "docs/templates/state/",
    requiredArtifactPaths: Object.freeze(["docs/templates/state/vmodel.json"]),
  }),
  Object.freeze({
    family: "prompt",
    sourcePrefix: "docs/templates/prompts/",
    artifactPrefix: "docs/templates/prompts/",
    requiredArtifactPaths: Object.freeze(["docs/templates/prompts/effort-classify.md"]),
  }),
  Object.freeze({
    // L6 雛形は docs/templates/vmodel/L6-function-spec.md の 1 本 (#2427)。artifact path は従来のまま。
    family: "design L6 projection (explicit)",
    sourcePath: "docs/templates/vmodel/L6-function-spec.md",
    artifactPath: "docs/templates/design/L6-function-spec-template.md",
    requiredArtifactPaths: Object.freeze(["docs/templates/design/L6-function-spec-template.md"]),
  }),
] as const);

export type AuthoringTemplateInventoryEntry = (typeof AUTHORING_TEMPLATE_INVENTORY)[number];
export type AuthoringTemplateFamily = AuthoringTemplateInventoryEntry["family"];

export const AUTHORING_TEMPLATE_ARTIFACT_PATHS = Object.freeze(
  AUTHORING_TEMPLATE_INVENTORY.flatMap((entry) => entry.requiredArtifactPaths),
);

// Retired authoring paths remain explicitly denied without being Pack inventory families.
// docs/templates/team/ は team 定義の projection 退役 (#1119 群4) 後も、旧 path の混入を拒否する。
const RETIRED_AUTHORING_ARTIFACT_PREFIXES = Object.freeze([
  "docs/templates/plan/",
  "docs/templates/team/",
]);

export interface AuthoringInventoryValidation {
  readonly ok: boolean;
  readonly missingFamilies: readonly string[];
  readonly duplicateFamilies: readonly string[];
  readonly unknownFamilies: readonly string[];
  readonly duplicateArtifactPaths: readonly string[];
  readonly missingArtifactPaths: readonly string[];
}

const FAMILY_NAMES = new Set<string>(AUTHORING_TEMPLATE_INVENTORY.map((entry) => entry.family));

function normalized(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\/+/, "");
}

function validRelativePath(path: string): boolean {
  const value = normalized(path).replace(/\/$/, "");
  return (
    value.length > 0 &&
    !value.startsWith("/") &&
    !/^[A-Za-z]:/.test(value) &&
    !value.includes("\0") &&
    !value.split("/").some((part) => part === "" || part === "." || part === "..")
  );
}

function matchesCanonicalInventoryShape(entry: AuthoringTemplateInventoryEntry): boolean {
  const expected = AUTHORING_TEMPLATE_INVENTORY.find(
    (candidate) => candidate.family === entry.family,
  );
  if (!expected) return false;
  if ("sourcePath" in entry) {
    return (
      "sourcePath" in expected &&
      "artifactPath" in expected &&
      entry.sourcePath === expected.sourcePath &&
      entry.artifactPath === expected.artifactPath
    );
  }
  return (
    "sourcePrefix" in expected &&
    "artifactPrefix" in expected &&
    entry.sourcePrefix === expected.sourcePrefix &&
    entry.artifactPrefix === expected.artifactPrefix
  );
}

export function validateAuthoringTemplateInventory(
  inventory: readonly AuthoringTemplateInventoryEntry[] = AUTHORING_TEMPLATE_INVENTORY,
): AuthoringInventoryValidation {
  const familyCounts = new Map<string, number>();
  const artifactCounts = new Map<string, number>();
  for (const entry of inventory) {
    familyCounts.set(entry.family, (familyCounts.get(entry.family) ?? 0) + 1);
    for (const path of entry.requiredArtifactPaths) {
      const key = normalized(path);
      artifactCounts.set(key, (artifactCounts.get(key) ?? 0) + 1);
    }
  }
  const expectedFamilies = [...FAMILY_NAMES];
  const presentFamilies = new Set(familyCounts.keys());
  const duplicateFamilies = [...familyCounts]
    .filter(([, count]) => count > 1)
    .map(([family]) => family)
    .sort();
  const unknownFamilies = [...presentFamilies].filter((family) => !FAMILY_NAMES.has(family)).sort();
  const missingFamilies = expectedFamilies.filter((family) => !presentFamilies.has(family)).sort();
  const duplicateArtifactPaths = [...artifactCounts]
    .filter(([, count]) => count > 1)
    .map(([path]) => path)
    .sort();
  const expectedArtifacts = new Set(AUTHORING_TEMPLATE_ARTIFACT_PATHS);
  const missingArtifactPaths = [...expectedArtifacts]
    .filter((path) => (artifactCounts.get(path) ?? 0) !== 1)
    .sort();
  const malformed = inventory.some((entry) => {
    const paths = [
      ...entry.requiredArtifactPaths,
      "sourcePath" in entry ? entry.sourcePath : entry.sourcePrefix,
      "artifactPath" in entry ? entry.artifactPath : entry.artifactPrefix,
    ];
    if (paths.some((path) => !validRelativePath(path))) return true;
    if (!matchesCanonicalInventoryShape(entry)) return true;
    if ("sourcePath" in entry) {
      return (
        entry.requiredArtifactPaths.length !== 1 ||
        entry.requiredArtifactPaths[0] !== entry.artifactPath
      );
    }
    const artifactPrefix = normalized(entry.artifactPrefix);
    return entry.requiredArtifactPaths.some((path) => !normalized(path).startsWith(artifactPrefix));
  });
  return Object.freeze({
    ok:
      !malformed &&
      missingFamilies.length === 0 &&
      duplicateFamilies.length === 0 &&
      unknownFamilies.length === 0 &&
      duplicateArtifactPaths.length === 0 &&
      missingArtifactPaths.length === 0,
    missingFamilies,
    duplicateFamilies,
    unknownFamilies,
    duplicateArtifactPaths,
    missingArtifactPaths,
  });
}

function entryForSource(path: string, inventory: readonly AuthoringTemplateInventoryEntry[]) {
  const value = normalized(path);
  return inventory.find((entry) =>
    "sourcePath" in entry
      ? value === normalized(entry.sourcePath)
      : value.startsWith(normalized(entry.sourcePrefix)),
  );
}

function entryForArtifact(path: string, inventory: readonly AuthoringTemplateInventoryEntry[]) {
  const value = normalized(path);
  return inventory.find((entry) =>
    "artifactPath" in entry
      ? value === normalized(entry.artifactPath)
      : value.startsWith(normalized(entry.artifactPrefix)),
  );
}

/** Returns the Pack path for a source path, or null when it is not authoring inventory. */
export function authoringArtifactPath(
  sourcePath: string,
  inventory: readonly AuthoringTemplateInventoryEntry[] = AUTHORING_TEMPLATE_INVENTORY,
): string | null {
  const value = normalized(sourcePath);
  const entry = entryForSource(value, inventory);
  if (!entry) return null;
  if ("artifactPath" in entry) return entry.artifactPath;
  return `${entry.artifactPrefix}${value.slice(entry.sourcePrefix.length)}`;
}

/** Returns the source path for a Pack path without any implicit fallback. */
export function authoringSourcePath(
  artifactPath: string,
  inventory: readonly AuthoringTemplateInventoryEntry[] = AUTHORING_TEMPLATE_INVENTORY,
): string | null {
  const value = normalized(artifactPath);
  const entry = entryForArtifact(value, inventory);
  if (!entry) return null;
  if ("sourcePath" in entry) return entry.sourcePath;
  return `${entry.sourcePrefix}${value.slice(entry.artifactPrefix.length)}`;
}

export function isAuthoringArtifactPath(
  path: string,
  inventory: readonly AuthoringTemplateInventoryEntry[] = AUTHORING_TEMPLATE_INVENTORY,
): boolean {
  return entryForArtifact(path, inventory) !== undefined;
}

function isInAuthoringFamilyPath(
  path: string,
  inventory: readonly AuthoringTemplateInventoryEntry[],
): boolean {
  const value = normalized(path);
  return inventory.some((entry) => {
    if ("artifactPath" in entry) {
      const parent = entry.artifactPath.slice(0, entry.artifactPath.lastIndexOf("/") + 1);
      return value === entry.artifactPath || value.startsWith(parent);
    }
    return value.startsWith(entry.artifactPrefix);
  });
}

export interface AuthoringArtifactSetValidation {
  readonly ok: boolean;
  readonly missingArtifactPaths: readonly string[];
  readonly duplicateArtifactPaths: readonly string[];
  readonly sourcePaths: readonly string[];
  readonly unknownArtifactPaths: readonly string[];
}

/**
 * Validates only the authoring portion of a larger Pack artifact set. An artifact set with no
 * authoring paths remains valid for backwards-compatible generic publication callers.
 */
export function validateAuthoringArtifactSet(
  paths: readonly string[],
  inventory: readonly AuthoringTemplateInventoryEntry[] = AUTHORING_TEMPLATE_INVENTORY,
): AuthoringArtifactSetValidation {
  const normalizedPaths = paths.map(normalized);
  const authoringPaths = normalizedPaths.filter((path) => isInAuthoringFamilyPath(path, inventory));
  const retiredArtifactPaths = normalizedPaths.filter((path) =>
    RETIRED_AUTHORING_ARTIFACT_PREFIXES.some((prefix) =>
      path.toLowerCase().startsWith(prefix.toLowerCase()),
    ),
  );
  const sourcePaths = normalizedPaths.filter((path) =>
    inventory.some((entry) => "sourcePath" in entry && path === normalized(entry.sourcePath)),
  );
  if (authoringPaths.length === 0 && sourcePaths.length === 0 && retiredArtifactPaths.length === 0)
    return {
      ok: true,
      missingArtifactPaths: [],
      duplicateArtifactPaths: [],
      sourcePaths: [],
      unknownArtifactPaths: [],
    };
  const counts = new Map<string, number>();
  for (const path of authoringPaths) counts.set(path, (counts.get(path) ?? 0) + 1);
  const duplicateArtifactPaths = [...counts]
    .filter(([, count]) => count > 1)
    .map(([path]) => path)
    .sort();
  const required = AUTHORING_TEMPLATE_ARTIFACT_PATHS.filter((path) =>
    inventory.some((entry) => entry.requiredArtifactPaths.includes(path)),
  );
  const missingArtifactPaths = required.filter((path) => (counts.get(path) ?? 0) !== 1);
  const unknownArtifactPaths = [
    ...new Set([
      ...authoringPaths.filter((path) => !required.includes(path)),
      ...retiredArtifactPaths,
    ]),
  ].sort();
  return Object.freeze({
    ok:
      sourcePaths.length === 0 &&
      duplicateArtifactPaths.length === 0 &&
      missingArtifactPaths.length === 0 &&
      unknownArtifactPaths.length === 0,
    missingArtifactPaths,
    duplicateArtifactPaths,
    sourcePaths,
    unknownArtifactPaths,
  });
}

export function authoringInventoryRequiredPaths(
  inventory: readonly AuthoringTemplateInventoryEntry[] = AUTHORING_TEMPLATE_INVENTORY,
): readonly string[] {
  return Object.freeze(inventory.flatMap((entry) => entry.requiredArtifactPaths));
}
