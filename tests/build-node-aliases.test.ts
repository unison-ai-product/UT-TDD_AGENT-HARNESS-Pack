import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { selectPackBuildInputs } from "../src/setup/pack-build-inputs.ts";
import { heavyAfterAll } from "./support/hook-bounds.ts";
import {
  FIXTURE_PACK_BUILD_INPUT_C1_NAMES,
  projectedBuildInputMappings,
} from "./support/pack-build-inputs-wiring-oracle.ts";
import { removeTestTree } from "./support/temp-tree.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

const builderModuleSpecifier: string = "../scripts/build-node.mjs";
const { buildNodeAliasSources } = (await import(builderModuleSpecifier)) as {
  buildNodeAliasSources: (treePaths: readonly string[]) => Record<string, string>;
};
const snapshotRoot = headSnapshotRoot();
const executionRequire = createRequire(resolve("package.json"));
const tempRoots: string[] = [];
const trackedSkillC1Names = [
  ...new Set(
    execFileSync("git", ["ls-files", "-z", "--", "skills", "product/parts/skills"], {
      cwd: snapshotRoot,
      encoding: "utf8",
      windowsHide: true,
    })
      .split("\0")
      .filter(
        (path) =>
          (path.startsWith("skills/") || path.startsWith("product/parts/skills/")) &&
          /\.(md|ya?ml)$/i.test(path),
      )
      .map((path) =>
        path.startsWith("skills/") ? path : `skills/${path.slice("product/parts/skills/".length)}`,
      ),
  ),
].sort();
if (trackedSkillC1Names.length === 0) throw new Error("tracked skill fixture inputs are missing");
const fixturePaths = [
  "docs/governance/node-toolchain-provenance.json",
  "tsconfig.node.json",
  "docs/governance/vmodel-document-catalog.md",
  ...FIXTURE_PACK_BUILD_INPUT_C1_NAMES.filter((path) => path.startsWith("docs/templates/vmodel/")),
];
const projectedPaths = new Map(
  projectedBuildInputMappings().map(({ c1Name, sourcePath }) => [c1Name, sourcePath]),
);
const vmodelConsumerSpecifiers = [
  ...readFileSync(join(snapshotRoot, "src/setup/vmodel-template-assets.ts"), "utf8").matchAll(
    /require\(["'](ut-tdd-vmodel-(?:templates\/[^"']+|document-catalog))["']\)/g,
  ),
].map((match) => match[1] as string);
const aliasC1Names = [
  ...FIXTURE_PACK_BUILD_INPUT_C1_NAMES.filter(
    (path) =>
      path === "docs/governance/vmodel-document-catalog.md" ||
      path.startsWith("docs/templates/vmodel/"),
  ),
  "docs/governance/gate-design.md",
  "docs/process/gates.md",
  "docs/process/vmodel-contract.yaml",
  "docs/governance/oracle-test-trace-baseline.json",
  "docs/governance/bun-debt-allowlist.json",
  ...trackedSkillC1Names,
];
const aliasKeys = aliasC1Names.map((path) =>
  path.startsWith("docs/templates/vmodel/")
    ? `ut-tdd-vmodel-templates/${path.slice("docs/templates/vmodel/".length)}`
    : path === "docs/governance/vmodel-document-catalog.md"
      ? "ut-tdd-vmodel-document-catalog"
      : path.startsWith("skills/")
        ? `ut-tdd-skills/${path.slice("skills/".length)}`
        : path.startsWith("docs/governance/") && path.includes("oracle-test-trace-baseline")
          ? "ut-tdd-oracle-test-trace-baseline"
          : path.startsWith("docs/governance/") && path.includes("bun-debt-allowlist")
            ? "ut-tdd-bun-debt-allowlist"
            : `ut-tdd-gate-assets/${path}`,
);

function sourcePath(c1Name: string, layout: "old" | "moved" | "mixed", index: number): string {
  const moved = c1Name.startsWith("docs/process/")
    ? `dev/${c1Name}`
    : c1Name.startsWith("docs/governance/")
      ? `dev/${c1Name}`
      : c1Name.startsWith("skills/")
        ? `product/parts/skills/${c1Name.slice("skills/".length)}`
        : (projectedPaths.get(c1Name) ?? c1Name);
  return layout === "old" || (layout === "mixed" && index % 2 === 0) ? c1Name : moved;
}

function writeFixtureFile(root: string, path: string, content: string): void {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
}

function hasAliasPlan(
  actual: Record<string, string>,
  expected: ReadonlyMap<string, string>,
): boolean {
  return (
    Object.keys(actual).length === expected.size &&
    [...expected].every(([key, source]) => actual[key] === `fixture-source:${source}`)
  );
}

function injectVirtualProcessRow(table: string): string {
  const rowPattern =
    /export const TARGET_PLACEMENT_ROWS: readonly TargetPlacementRow\[\] = Object\.freeze\(\[\r?\n/;
  const lineEnding = table.includes("\r\n") ? "\r\n" : "\n";
  const row = `  pathRow({ id: "TPR-079", cls: "dev", target: "dev/docs/process/", source: "docs/process/" }),${lineEnding}`;
  const updated = table.includes('id: "TPR-079"')
    ? table
    : table.replace(rowPattern, (anchor) => `${anchor}${row}`);
  return updated.replace(
    /^\s*trn\(\{ id: "TRN-016", path: "docs\/process\/", reason: "O-09" \}\),\r?\n/gm,
    "",
  );
}

function verifyVirtualProcessRow(root: string): void {
  const check = [
    'import { PRODUCTION_ROW_IDS, TARGET_PLACEMENT_ROWS, TRANSITIONAL_PLACEMENT_ROWS } from "./src/schema/file-placement-table.ts";',
    'const row = TARGET_PLACEMENT_ROWS.find(({ id }) => id === "TPR-079");',
    'if (!row || !PRODUCTION_ROW_IDS.includes("TPR-079") || row.target !== "dev/docs/process/") process.exit(1);',
    'if (TRANSITIONAL_PLACEMENT_ROWS.some(({ id }) => id === "TRN-016")) process.exit(1);',
  ].join("\n");
  execFileSync(process.execPath, ["--input-type=module", "-e", check], {
    cwd: root,
    windowsHide: true,
  });
}

function run(root: string, args: string[]): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

// fixture への copy と実行で同じ 1 つの path を使う (移動の書き換えがこの 1 箇所に掛かる)。
const BUILD_SCRIPT = "dev/scripts/build-node.mjs";

function buildFixture(layout: "old" | "moved" | "mixed", invalid?: "missing" | "duplicate") {
  const root = mkdtempSync(join(tmpdir(), "ut-pack-build-node-alias-"));
  tempRoots.push(root);
  const files = [
    BUILD_SCRIPT,
    "src/git/harness-source-checkout.ts",
    "src/git/logical-root-placement.ts",
    "src/runtime/windows-hide.ts",
    "src/setup/pack-build-inputs.ts",
    "src/setup/vmodel-template-assets.ts",
    "src/schema/file-placement.ts",
    "src/schema/file-placement-table.ts",
  ];
  for (const path of files) {
    const source = join(snapshotRoot, path);
    if (existsSync(source)) {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      const contents = readFileSync(source);
      writeFileSync(
        target,
        path === "src/schema/file-placement-table.ts"
          ? injectVirtualProcessRow(contents.toString("utf8"))
          : contents,
      );
    }
  }
  writeFixtureFile(root, "package.json", '{"type":"module"}\n');
  verifyVirtualProcessRow(root);
  const imports = aliasKeys.map(
    (key, index) => `import asset${index} from ${JSON.stringify(key)};`,
  );
  const embedded = aliasKeys.map((key, index) => `${JSON.stringify(key)}:asset${index}`).join(",");
  writeFixtureFile(
    root,
    "src/cli.ts",
    `${imports.join("\n")}\nexport const embedded = {${embedded}};\n`,
  );
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root, windowsHide: true });
  execFileSync("git", ["add", "-A"], { cwd: root, windowsHide: true });
  for (const [index, c1Name] of aliasC1Names.entries()) {
    if (invalid === "missing" && c1Name === "docs/process/gates.md") continue;
    const path = sourcePath(c1Name, layout, index);
    writeFixtureFile(root, path, `fixture-source:${path}`);
  }
  if (invalid === "duplicate") {
    writeFixtureFile(root, "docs/process/gates.md", "fixture-source:docs/process/gates.md");
    writeFixtureFile(root, "dev/docs/process/gates.md", "fixture-source:dev/docs/process/gates.md");
  }
  for (const [index, c1Name] of fixturePaths.entries()) {
    if (!aliasC1Names.includes(c1Name))
      writeFixtureFile(
        root,
        sourcePath(c1Name, layout, index),
        `fixture-source:${sourcePath(c1Name, layout, index)}`,
      );
  }
  const treePaths = [
    ...aliasC1Names.map((c1Name, index) => sourcePath(c1Name, layout, index)),
    ...fixturePaths
      .filter((c1Name) => !aliasC1Names.includes(c1Name))
      .map((c1Name, index) => sourcePath(c1Name, layout, index)),
  ];
  execFileSync("git", ["add", "-A"], { cwd: root, windowsHide: true });
  const modules = join(root, "node_modules");
  mkdirSync(join(modules, "@esbuild"), { recursive: true });
  cpSync(dirname(executionRequire.resolve("esbuild/package.json")), join(modules, "esbuild"), {
    recursive: true,
  });
  const platformPackage = `${process.platform}-${process.arch}`;
  cpSync(
    dirname(executionRequire.resolve(`@esbuild/${platformPackage}/package.json`)),
    join(modules, "@esbuild", platformPackage),
    { recursive: true },
  );
  cpSync(dirname(executionRequire.resolve("zod/package.json")), join(modules, "zod"), {
    recursive: true,
  });
  return {
    root,
    treePaths,
    expectedPlan: new Map(
      aliasKeys.map((key, index) => [
        key,
        sourcePath(aliasC1Names[index] as string, layout, index),
      ]),
    ),
  };
}

heavyAfterAll("teardown", () => {
  for (const root of tempRoots) removeTestTree(root);
});

describe("dev/scripts/build-node.mjs source aliases (#2234)", () => {
  it("CANDIDATE-U-PKBIN-024 maps all old tracked inputs to stable alias keys", () => {
    const plan = buildNodeAliasSources([...fixturePaths, ...aliasC1Names]);
    expect(Object.keys(plan).sort()).toEqual([...aliasKeys].sort());
    expect(plan["ut-tdd-gate-assets/docs/process/gates.md"]).toBe("docs/process/gates.md");
    expect(plan["ut-tdd-vmodel-document-catalog"]).toBe(
      "docs/governance/vmodel-document-catalog.md",
    );
  });

  it("CANDIDATE-U-PKBIN-025 compares every vmodel require and detects alias mutations", () => {
    const templateConsumerSpecifiers = vmodelConsumerSpecifiers.filter((key) =>
      key.startsWith("ut-tdd-vmodel-templates/"),
    );
    expect(
      templateConsumerSpecifiers.filter((key) => key === "ut-tdd-vmodel-templates/README.md")
        .length,
    ).toBeGreaterThan(1);
    expect(vmodelConsumerSpecifiers).toContain("ut-tdd-vmodel-document-catalog");
    const templateAliases = aliasKeys.filter((key) => key.startsWith("ut-tdd-vmodel-templates/"));
    expect(new Set(templateConsumerSpecifiers)).toEqual(new Set(templateAliases));
    expect(new Set(vmodelConsumerSpecifiers)).toEqual(
      new Set(aliasKeys.filter((key) => key.startsWith("ut-tdd-vmodel-"))),
    );
    expect(templateAliases).toContain("ut-tdd-vmodel-templates/README.md");
    expect(templateAliases.some((key) => key.startsWith("ut-tdd-vmodel-templates/optional/"))).toBe(
      true,
    );
    expect(templateAliases.some((key) => key.includes("review-examples/"))).toBe(false);
    const expected = new Map(
      aliasKeys.map((key, index) => [key, sourcePath(aliasC1Names[index] as string, "old", index)]),
    );
    const correct = Object.fromEntries(
      [...expected].map(([key, source]) => [key, `fixture-source:${source}`]),
    );
    const gateKey = "ut-tdd-gate-assets/docs/process/gates.md";
    expect(correct).toHaveProperty(gateKey);
    const wrongAlias: Record<string, string> = {
      ...correct,
      "ut-tdd-gate-assets/docs/process/wrong.md": correct[gateKey],
    };
    delete wrongAlias[gateKey];
    const wrongSource = {
      ...correct,
      [gateKey]: "fixture-source:docs/governance/gate-design.md",
    };
    expect(wrongSource[gateKey] === correct[gateKey]).toBe(false);
    expect(hasAliasPlan(correct, expected)).toBe(true);
    expect(hasAliasPlan(wrongAlias, expected)).toBe(false);
    expect(hasAliasPlan(wrongSource, expected)).toBe(false);
  });

  it.each([
    "old",
    "moved",
    "mixed",
  ] as const)("CANDIDATE-U-PKBIN-027 builds the %s tracked layout with stable aliases", async (layout) => {
    const fixture = buildFixture(layout);
    const selected = selectPackBuildInputs(fixture.treePaths);
    expect(selected.ok).toBe(true);
    if (selected.ok)
      expect([...selected.paths].sort()).toEqual([...FIXTURE_PACK_BUILD_INPUT_C1_NAMES].sort());
    const output = join(fixture.root, "dist/node.mjs");
    const metafile = join(fixture.root, "dist/node.metafile.json");
    const result = run(fixture.root, [join(fixture.root, BUILD_SCRIPT), output, metafile]);
    expect(result.status, result.output).toBe(0);
    const inputs = Object.keys(
      JSON.parse(readFileSync(metafile, "utf8")).inputs as Record<string, unknown>,
    );
    for (const expected of fixture.expectedPlan.values()) expect(inputs).toContain(expected);
    const bundle = (await import(pathToFileURL(output).href)) as {
      embedded: Record<string, string>;
    };
    expect(hasAliasPlan(bundle.embedded, fixture.expectedPlan)).toBe(true);
  }, 300_000);

  it.each([
    ["missing", "pack_build_input_mapping_missing"],
    ["duplicate", "pack_build_input_mapping_duplicate"],
  ] as const)(
    "CANDIDATE-U-PKBIN-026 rejects %s source candidates with the existing mapping reason",
    (invalid, reason) => {
      const fixture = buildFixture("old", invalid);
      const result = run(fixture.root, [join(fixture.root, BUILD_SCRIPT)]);
      expect(result.status === 0).toBe(false);
      expect(result.output).toContain(reason);
      expect(existsSync(join(fixture.root, "dist/node-generations/manual/ut-tdd.mjs"))).toBe(false);
    },
    300_000,
  );

  it("CANDIDATE-U-PKBIN-026 reports an empty tracked skill set as a missing build input", () => {
    const treePaths = [...fixturePaths, ...aliasC1Names].filter(
      (path) => !path.startsWith("skills/"),
    );
    expect(() => buildNodeAliasSources(treePaths)).toThrow("pack_build_input_missing: skills/");
  });

  it("CANDIDATE-U-PKBIN-026 reports an empty template source set with its selection reason", () => {
    const treePaths = [...fixturePaths, ...aliasC1Names].filter(
      (path) => !path.startsWith("docs/templates/vmodel/"),
    );
    expect(() => buildNodeAliasSources(treePaths)).toThrow("pack_build_input_template_set_empty");
  });

  it("CANDIDATE-U-PKBIN-026 reports a missing catalog with its existing selection reason", () => {
    const treePaths = [...fixturePaths, ...aliasC1Names].filter(
      (path) => path !== "docs/governance/vmodel-document-catalog.md",
    );
    const selected = selectPackBuildInputs(treePaths, (path) => treePaths.includes(path));
    expect(selected.ok).toBe(false);
    if (!selected.ok)
      expect(selected.reasons).toContainEqual({
        code: "pack_build_input_missing",
        path: "docs/governance/vmodel-document-catalog.md",
      });
  });

  it("CANDIDATE-U-PKBIN-026 reports a missing gate asset with the existing mapping reason", () => {
    const treePaths = [...fixturePaths, ...aliasC1Names].filter(
      (path) => path !== "docs/process/gates.md",
    );
    expect(() => buildNodeAliasSources(treePaths)).toThrow(
      "pack_build_input_mapping_missing: docs/process/gates.md",
    );
  });
});
