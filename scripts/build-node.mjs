import "../src/runtime/windows-hide.ts";
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPackSourceMappingResolver,
  selectPackBuildInputs,
} from "../src/setup/pack-build-inputs.ts";

const SKILL_SOURCE_ROOT = "skills/";
const SKILL_TARGET_ROOT = "product/parts/skills/";
const GATE_ASSET_C1_NAMES = [
  "docs/governance/gate-design.md",
  "docs/process/gates.md",
  "docs/process/vmodel-contract.yaml",
];
const SINGLE_ASSET_ALIASES = [
  {
    c1Name: "docs/governance/oracle-test-trace-baseline.json",
    alias: "ut-tdd-oracle-test-trace-baseline",
  },
  {
    c1Name: "docs/governance/bun-debt-allowlist.json",
    alias: "ut-tdd-bun-debt-allowlist",
  },
];
const VModelCatalog = "docs/governance/vmodel-document-catalog.md";
const VModelTemplateRoot = "docs/templates/vmodel/";

function sourceReasons(reasons) {
  throw new Error(
    reasons
      .map((reason) => ("path" in reason ? `${reason.code}: ${reason.path}` : reason.code))
      .join("\n"),
  );
}

function skillRelativeNames(treePaths) {
  const names = new Set();
  for (const path of treePaths) {
    const normalized = path.replaceAll("\\", "/");
    const root = normalized.startsWith(SKILL_SOURCE_ROOT)
      ? SKILL_SOURCE_ROOT
      : normalized.startsWith(SKILL_TARGET_ROOT)
        ? SKILL_TARGET_ROOT
        : null;
    if (root && /\.(md|ya?ml)$/i.test(normalized)) names.add(normalized.slice(root.length));
  }
  if (names.size === 0) throw new Error("pack_build_input_missing: skills/");
  return [...names].sort();
}

function buildAliasEntries(mappings, skillNames) {
  const sourceByC1Name = new Map(mappings.map(({ c1Name, sourcePath }) => [c1Name, sourcePath]));
  const entries = [
    ...skillNames.map((name) => [
      `ut-tdd-skills/${name}`,
      sourceByC1Name.get(`${SKILL_SOURCE_ROOT}${name}`),
    ]),
    ...GATE_ASSET_C1_NAMES.map((c1Name) => [
      `ut-tdd-gate-assets/${c1Name}`,
      sourceByC1Name.get(c1Name),
    ]),
    ...SINGLE_ASSET_ALIASES.map(({ c1Name, alias }) => [alias, sourceByC1Name.get(c1Name)]),
    ...mappings.flatMap(({ c1Name, sourcePath }) => {
      if (c1Name === VModelCatalog) return [["ut-tdd-vmodel-document-catalog", sourcePath]];
      if (c1Name.startsWith(VModelTemplateRoot))
        return [[`ut-tdd-vmodel-templates/${c1Name.slice(VModelTemplateRoot.length)}`, sourcePath]];
      return [];
    }),
  ];
  return entries;
}

/** Resolve stable C1 consumer aliases through the shared source-placement resolver. */
export function buildNodeAliasSources(treePaths) {
  const skills = skillRelativeNames(treePaths);
  const selected = selectPackBuildInputs(treePaths);
  if (!selected.ok) sourceReasons(selected.reasons);

  const otherC1Names = [
    ...GATE_ASSET_C1_NAMES,
    ...SINGLE_ASSET_ALIASES.map(({ c1Name }) => c1Name),
    ...skills.map((name) => `${SKILL_SOURCE_ROOT}${name}`),
  ];
  const mappings = createPackSourceMappingResolver({ treePaths }).resolve([
    ...selected.mappings.map(({ c1Name }) => c1Name),
    ...otherC1Names,
  ]);
  if (!mappings.ok) sourceReasons(mappings.reasons);

  return Object.fromEntries(buildAliasEntries(mappings.mappings, skills));
}

function invokedAsMain(moduleUrl, entryPath) {
  if (!entryPath) return false;
  const modulePath = resolve(fileURLToPath(moduleUrl));
  const invokedPath = resolve(entryPath);
  return process.platform === "win32"
    ? modulePath.toLowerCase() === invokedPath.toLowerCase()
    : modulePath === invokedPath;
}

async function main() {
  const root = resolve(process.env.UT_TDD_REPO_ROOT ?? process.cwd());
  const output = resolve(process.argv[2] ?? resolve(root, "dist/node-generations/manual/ut-tdd.mjs"));
  const metafile = resolve(process.argv[3] ?? `${output}.metafile.json`);

  if (process.version !== "v24.22.3") {
    throw new Error(`reviewed Node required: v24.22.3 (got ${process.version})`);
  }
  const trackedPaths = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);
  const alias = Object.fromEntries(
    Object.entries(buildNodeAliasSources(trackedPaths)).map(([name, path]) => [
      name,
      resolve(root, path),
    ]),
  );
  await mkdir(dirname(output), { recursive: true });
  const temporary = `${output}.staging-${process.pid}`;
  try {
    const result = await build({
      absWorkingDir: root,
      entryPoints: [resolve(root, "src/cli.ts")],
      outfile: temporary,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node24",
      loader: { ".md": "text", ".yaml": "text", ".yml": "text", ".json": "text" },
      alias,
      define: { __UT_TDD_BUNDLED__: "true" },
      // commander is CommonJS and uses a dynamic builtin require. Provide the
      // Node ESM bridge so the sealed output is executable by the Node authority.
      banner: {
        js: 'import { createRequire as __nodeCreateRequire } from "node:module"; import { fileURLToPath as __nodeFileURLToPath } from "node:url"; import { dirname as __nodeDirname } from "node:path"; const require = __nodeCreateRequire(import.meta.url); const __filename = __nodeFileURLToPath(import.meta.url); const __dirname = __nodeDirname(__filename);',
      },
      metafile: true,
      sourcemap: false,
    });
    if (!result.metafile) throw new Error("authoritative Node builder did not produce metafile");
    await writeFile(metafile, `${JSON.stringify(result.metafile)}\n`, "utf8");
    await rename(temporary, output);
  } finally {
    await rm(temporary, { force: true });
  }
  await readFile(output);
}

if (invokedAsMain(import.meta.url, process.argv[1])) await main();
