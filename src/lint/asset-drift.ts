import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { placedRootDir } from "../shared/design-root.ts";
import { hasPersonalAbsolutePath, LEGACY_SOURCE_REPO } from "./personal-path.ts";

export type AssetType = "agent" | "skill" | "prompt";

export interface AssetDoc {
  path: string;
  type: AssetType;
  id: string;
  text: string;
}

export interface AssetDriftInput {
  assets: AssetDoc[];
  skillRootExists: boolean;
  skillDocCount: number;
  enrolledRootCount: number;
  /** 選んだ skills の root (repo 相対)。省略時は従来の `skills`。 */
  skillRootPath?: string;
}

export interface AssetDriftViolation {
  kind:
    | "legacy-source-path-residue"
    | "legacy-command-residue"
    | "legacy-runtime-name-residue"
    | "empty-docs-skills";
  path?: string;
  detail: string;
}

export interface AssetDriftResult {
  ok: boolean;
  checkedAssets: number;
  violations: AssetDriftViolation[];
}

const LEGACY_SOURCE_PATH_PATTERNS = [
  new RegExp(`~/${LEGACY_SOURCE_REPO}`),
  new RegExp(LEGACY_SOURCE_REPO),
];

const LEGACY_RUNTIME_NAME = ["he", "lix"].join("");
const LEGACY_RUNTIME_ENV_PREFIX = LEGACY_RUNTIME_NAME.toUpperCase();
const LEGACY_COMMAND_PATTERNS = [
  new RegExp(String.raw`\b${LEGACY_RUNTIME_NAME}\s+(codex|claude|plan|gate|handover)\b`, "i"),
];
const LEGACY_RUNTIME_NAME_PATTERNS = [
  new RegExp(String.raw`\bpmo-${LEGACY_RUNTIME_NAME}-`, "i"),
  new RegExp(String.raw`\b${LEGACY_RUNTIME_ENV_PREFIX}(_|\b)`),
  // FR-026 旧 9-mode 残骸 (module-drift.md §3.2)。
  /\b9-mode\b/i,
];

function hasNonGitkeepFile(dir: string): boolean {
  if (!existsSync(dir)) return false;
  return readdirSync(dir, { withFileTypes: true }).some(
    (entry) => entry.isFile() && entry.name !== ".gitkeep",
  );
}

function loadAssetFiles(repoRoot: string, relDir: string, type: AssetType): AssetDoc[] {
  const dir = join(repoRoot, relDir);
  if (!existsSync(dir)) return [];
  const pending = [dir];
  const files: string[] = [];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) continue;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(path);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        files.push(path);
      }
    }
  }
  return files
    .map((path) => ({
      path: relative(repoRoot, path).replace(/\\/g, "/"),
      type,
      id: basename(path, ".md"),
      text: readFileSync(path, "utf8"),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * 候補を先頭から試し、最初に実在する root を返す。どれも無ければ最後の候補 (旧配置)。
 * 新配置 (移動表の行で写した dir) を旧配置より先に置く (template-governance-dual-root.md §4.2)。
 */
function selectAssetRoot(repoRoot: string, oldRoots: readonly string[]): string {
  const first = oldRoots[0] as string;
  const placed = placedRootDir(first);
  const candidates = [...(placed === null ? [] : [placed]), ...oldRoots];
  return candidates.find((rel) => existsSync(join(repoRoot, rel))) ?? (candidates.at(-1) as string);
}

export function loadAssetDriftInput(repoRoot: string): AssetDriftInput {
  const agentMemoryRoot = join(repoRoot, ".claude", "agent-memory");
  const skillRootRel = selectAssetRoot(repoRoot, ["skills", "docs/skills"]);
  const skillRoot = join(repoRoot, skillRootRel);
  const promptRootRel = selectAssetRoot(repoRoot, ["docs/templates/prompts"]);
  const promptRoot = join(repoRoot, promptRootRel);
  const skillDocs = loadAssetFiles(repoRoot, skillRootRel, "skill");
  const extraSkillFiles = hasNonGitkeepFile(skillRoot) ? 1 : 0;
  return {
    assets: [
      ...loadAssetFiles(repoRoot, join(".claude", "agent-memory"), "agent"),
      ...skillDocs,
      ...loadAssetFiles(repoRoot, promptRootRel, "prompt"),
    ],
    skillRootExists: existsSync(skillRoot),
    skillDocCount: skillDocs.length + extraSkillFiles,
    enrolledRootCount: [agentMemoryRoot, skillRoot, promptRoot].filter((p) => existsSync(p)).length,
    skillRootPath: skillRootRel,
  };
}

export function analyzeAssetDrift(input: AssetDriftInput): AssetDriftResult {
  const violations: AssetDriftViolation[] = [];

  for (const asset of input.assets) {
    for (const pattern of LEGACY_SOURCE_PATH_PATTERNS) {
      if (pattern.test(asset.text) || hasPersonalAbsolutePath(asset.text)) {
        violations.push({
          kind: "legacy-source-path-residue",
          path: asset.path,
          detail: "legacy source or personal workspace path residue",
        });
        break;
      }
    }
    for (const pattern of LEGACY_COMMAND_PATTERNS) {
      if (pattern.test(asset.text)) {
        violations.push({
          kind: "legacy-command-residue",
          path: asset.path,
          detail: "legacy runtime command delegation residue",
        });
        break;
      }
    }
    for (const pattern of LEGACY_RUNTIME_NAME_PATTERNS) {
      if (pattern.test(asset.text)) {
        violations.push({
          kind: "legacy-runtime-name-residue",
          path: asset.path,
          detail: "legacy runtime name residue",
        });
        break;
      }
    }
  }

  if (input.enrolledRootCount === 0) {
    return {
      ok: true,
      checkedAssets: 0,
      violations: [],
    };
  }

  if (!input.skillRootExists || input.skillDocCount === 0) {
    violations.push({
      kind: "empty-docs-skills",
      path: input.skillRootPath ?? "skills",
      detail: "skills or docs/skills has no curated non-.gitkeep asset",
    });
  }

  return {
    ok: violations.length === 0,
    checkedAssets: input.assets.length,
    violations,
  };
}

export function assetDriftMessages(result: AssetDriftResult): string[] {
  if (result.ok) {
    return [
      `asset-drift - OK (agent/skill/prompt docs=${result.checkedAssets}, legacy_source_path_residue=0, legacy_command_residue=0, legacy_runtime_name_residue=0)`,
    ];
  }
  return result.violations.map((v) => {
    const loc = v.path ? `${v.path}: ` : "";
    return `asset-drift - violation: ${loc}${v.kind} (${v.detail})`;
  });
}
