import { describe, expect, it, vi } from "vitest";
import { buildCleanDistributionPlan } from "../src/setup/distribution.ts";
import {
  createPackArtifactRenderer,
  type PackArtifactPair,
} from "../src/setup/pack-reference-projection.ts";
import {
  materializeReleaseArtifacts,
  type ReleaseSourceEntry,
} from "../src/setup/release-materializer.ts";
import {
  PACK_REFERENCE_BROKEN,
  PACK_REFERENCE_DIRS,
  PACK_REFERENCE_FIXTURE,
  PACK_REFERENCE_PACKAGE_JSON,
} from "./support/pack-reference-fixture.ts";
import { referenceTargets } from "./support/pack-reference-oracle.ts";

// L7: dev/docs/test-design/harness/L7-unit/L7-pack-build-inputs-test-design.md CANDIDATE-U-PKBIN-028..032, 036, 038.
const { tests: T, scripts: S } = PACK_REFERENCE_DIRS;
const bytes = (text: string): Uint8Array => Buffer.from(text, "utf8");
const textOf = (content: Uint8Array): string => Buffer.from(content).toString("utf8");
const movedTree = PACK_REFERENCE_FIXTURE.map(({ source }) => source);
const movedPairs = PACK_REFERENCE_FIXTURE.map(({ source, c1 }) => ({
  sourcePath: source,
  artifactPath: c1,
}));

/** Renders one TS artifact of the moved fixture tree with extra tree paths / artifact pairs. */
function renderOne(
  content: string,
  extra: { tree?: readonly string[]; pairs?: readonly PackArtifactPair[] } = {},
) {
  const pair = { sourcePath: `dev/${T}/pkref-one.ts`, artifactPath: `${T}/pkref-one.ts` };
  const pairs = [...movedPairs, ...(extra.pairs ?? []), pair];
  const renderer = createPackArtifactRenderer({
    treePaths: [...movedTree, ...(extra.tree ?? []), ...pairs.map((item) => item.sourcePath)],
    pairs,
  });
  const result = renderer.render(pair, bytes(content));
  return result.ok ? textOf(result.bytes) : result.reasons;
}
const rejected = (code: string) => [{ code, path: `dev/${T}/pkref-one.ts` }];

describe("Pack artifact reference projection", () => {
  it("CANDIDATE-U-PKBIN-028: 列挙した参照だけを C1 の配置に合わせ、他の bytes を変えない", () => {
    const renderer = createPackArtifactRenderer({ treePaths: movedTree, pairs: movedPairs });
    for (const file of PACK_REFERENCE_FIXTURE) {
      const pair = { sourcePath: file.source, artifactPath: file.c1 };
      const result = renderer.render(pair, bytes(file.before));
      expect(result.ok, file.source).toBe(true);
      if (result.ok) expect(textOf(result.bytes), file.source).toBe(file.after ?? file.before);
    }
    expect(renderer.renders("product/parts/skills/pkref/SKILL.md")).toBe(false);

    const pkg = createPackArtifactRenderer({
      treePaths: [...movedTree, "package.json"],
      pairs: movedPairs,
    }).render(
      { sourcePath: "package.json", artifactPath: "package.json" },
      bytes(PACK_REFERENCE_PACKAGE_JSON.source),
    );
    expect(pkg.ok).toBe(true);
    if (!pkg.ok) return;
    const parsed = JSON.parse(textOf(pkg.bytes));
    expect(parsed.scripts.check).toBe(PACK_REFERENCE_PACKAGE_JSON.checkScript);
    expect(parsed.files).toEqual(PACK_REFERENCE_PACKAGE_JSON.files);
    // The existing package.json transform still runs after the projection.
    expect(parsed.scripts.test).toBe("npm run test:pack");
  });

  it("CANDIDATE-U-PKBIN-028 (regression): escape を含む文字列も、復号した参照先で計算し直す", () => {
    // String.raw keeps the escapes in the artifact text; both spellings are valid references.
    const slash = String.raw`\u002f`;
    const cases = [
      ["vitest.config.ts", `export default { test: { include: ["dev${slash}${T}/**/*.ts"] } };\n`],
      [
        "vitest.config.ts",
        `export default { test: { include: ['dev${slash}${T}/it\\'s/*.ts'] } };\n`,
      ],
      ["tsconfig.json", `{ "include": ["dev${slash}${T}/**/*.ts"] }\n`],
      ["biome.json", `{ "files": { "includes": ["!dev${slash}${T}/**"] } }\n`],
    ] as const;
    const expected = [
      `export default { test: { include: ["${T}/**/*.ts"] } };\n`,
      `export default { test: { include: ['${T}/it\\'s/*.ts'] } };\n`,
      `{ "include": ["${T}/**/*.ts"] }\n`,
      `{ "files": { "includes": ["!${T}/**"] } }\n`,
    ];
    const renderer = createPackArtifactRenderer({
      treePaths: [...movedTree, `dev/${T}/it's/pkref.ts`],
      pairs: [
        ...movedPairs,
        { sourcePath: `dev/${T}/it's/pkref.ts`, artifactPath: `${T}/it's/pkref.ts` },
      ],
    });
    const rendered = cases.map(([path, text]) => {
      const result = renderer.render({ sourcePath: path, artifactPath: path }, bytes(text));
      return result.ok ? textOf(result.bytes) : result.reasons;
    });
    expect(rendered).toEqual(expected);
    expect(renderOne(`import "../..${slash}src/pkref-a.ts?raw";\n`)).toBe(
      'import "../src/pkref-a.ts?raw";\n',
    );
    const pkg = renderer.render(
      { sourcePath: "package.json", artifactPath: "package.json" },
      bytes(`{"scripts":{"check":"node dev${slash}${S}/pkref-run.mjs \\"a b\\" \${HOME}"}}\n`),
    );
    expect(pkg.ok && JSON.parse(textOf(pkg.bytes)).scripts.check).toBe(
      `node ${S}/pkref-run.mjs "a b" \${HOME}`,
    );
  });

  it("CANDIDATE-U-PKBIN-028 (regression): 投影が働く Pack の lint は整形と並び順を見ない。投影しない入力では変えない", () => {
    const pair = { sourcePath: "package.json", artifactPath: "package.json" };
    const lintOf = (treePaths: string[], pairs: PackArtifactPair[], lint: string) => {
      const text = JSON.stringify({ name: "fixture", scripts: { lint } });
      const result = createPackArtifactRenderer({ treePaths, pairs }).render(pair, bytes(text));
      return result.ok ? JSON.parse(textOf(result.bytes)).scripts.lint : result.reasons;
    };
    const moved = [...movedTree, "package.json"];
    expect(lintOf(moved, movedPairs, `biome check src dev/${T}`)).toBe(`biome lint src ${T}`);
    expect(lintOf(moved, movedPairs, "biome check src")).toBe("biome check src");
    expect(lintOf(["package.json"], [pair], `biome check src ${T}`)).toBe(`biome check src ${T}`);
  });

  it("CANDIDATE-U-PKBIN-029: 旧配置と C1 の再入力は構文解析せず bytes をそのまま返す", () => {
    const loadTypeScript = vi.fn(() => {
      throw new Error("the parser must not be loaded");
    });
    const oldLayout = PACK_REFERENCE_FIXTURE.map((file) => ({
      pair: { sourcePath: file.c1, artifactPath: file.c1 },
      text: file.after ?? file.before,
    }));
    const unresolved = {
      pair: { sourcePath: PACK_REFERENCE_BROKEN.c1, artifactPath: PACK_REFERENCE_BROKEN.c1 },
      text: PACK_REFERENCE_BROKEN.before,
    };
    for (const inputs of [oldLayout, [...oldLayout, unresolved]]) {
      const pairs = inputs.map(({ pair }) => pair);
      const renderer = createPackArtifactRenderer({
        treePaths: pairs.map((pair) => pair.sourcePath),
        pairs,
        loadTypeScript,
      });
      for (const { pair, text } of inputs) {
        expect(renderer.renders(pair.artifactPath)).toBe(false);
        const input = bytes(text);
        const result = renderer.render(pair, input);
        expect(result).toEqual({ ok: true, bytes: input });
      }
    }
    expect(loadTypeScript).not.toHaveBeenCalled();
  });

  it("CANDIDATE-U-PKBIN-030: 解決できない参照を止め、node_modules は C1 の位置から計算し直す", () => {
    expect(renderOne('import "../../src/pkref-missing.ts";\n')).toEqual(
      rejected("pack_reference_unresolved"),
    );
    expect(renderOne('import "../../node_modules/pkref/index.js";\n')).toBe(
      'import "../node_modules/pkref/index.js";\n',
    );
  });

  it("CANDIDATE-U-PKBIN-028 (regression): 行継続を含む参照を書き換えても行数を保つ", () => {
    for (const eol of ["\n", "\r\n"]) {
      const source = `import "../../src/\\${eol}pkref-a.ts";\nexport const next = 1;\n`;
      const expected = `import "../src/pkref-a.ts\\${eol}";\nexport const next = 1;\n`;
      expect(renderOne(source)).toBe(expected);
    }
  });

  it("CANDIDATE-U-PKBIN-031: 候補や接頭辞が 1 つに決まらない参照を止める", () => {
    const twins = { tree: ["src/pkref-twin.ts", "src/pkref-twin.js"] };
    const source = 'import "../../src/pkref-twin";\n';
    expect(renderOne(source, twins)).toEqual(rejected("pack_reference_ambiguous"));
    // An exact path wins even when candidates with an added extension also exist.
    expect(renderOne(source, { tree: [...twins.tree, "src/pkref-twin"] })).toBe(
      'import "../src/pkref-twin";\n',
    );

    const pairs = [
      ...movedPairs,
      { sourcePath: `dev/${T}/pkref-stray.ts`, artifactPath: "src/pkref-stray.ts" },
    ];
    const mixed = createPackArtifactRenderer({
      treePaths: pairs.map((pair) => pair.sourcePath),
      pairs,
    }).render(
      { sourcePath: "tsconfig.json", artifactPath: "tsconfig.json" },
      bytes(`{ "include": ["dev/${T}/**/*.ts"] }\n`),
    );
    expect(mixed).toEqual({
      ok: false,
      reasons: [{ code: "pack_reference_ambiguous", path: "tsconfig.json" }],
    });
  });

  it("CANDIDATE-U-PKBIN-032: 動いた配布対象外の参照先だけを止める", () => {
    const tree = [`dev/${S}/pkref-private.mjs`, "src/web/pkref-private.ts"];
    expect(renderOne(`import "../${S}/pkref-private.mjs";\n`, { tree })).toEqual(
      rejected("pack_reference_not_distributed"),
    );
    expect(renderOne('import "../../src/web/pkref-private.ts";\n', { tree })).toBe(
      'import "../src/web/pkref-private.ts";\n',
    );
  });

  it.each([
    ["1", "sha256:08a3eb261ab944c5026567c213bd0cc3a4ef9feb1dbac35216920e20ae19383e"],
    ["2", "sha256:08a3eb261ab944c5026567c213bd0cc3a4ef9feb1dbac35216920e20ae19383e"],
  ] as const)("CANDIDATE-U-PKBIN-036: v%s の旧配置の digest は保存済みの値のまま", (version, stored) => {
    // Stored before the projection existed; never recompute it from the current implementation.
    const extra: ReleaseSourceEntry[] = [
      { path: `${T}/pkref.test.ts`, mode: "100644", content: bytes('import "../src/gone.ts";\n') },
      { path: `${S}/pkref-run.mjs`, mode: "100755", content: bytes('import "../src/a.ts";\n') },
      { path: "tsconfig.json", mode: "100644", content: bytes(`{"include":["${T}/**/*.ts"]}\n`) },
    ];
    const required = [
      "README.md",
      "package.json",
      ...buildCleanDistributionPlan({ paths: [] }).missingRequired,
    ];
    const entries = [...new Set(required)].map((path) => ({
      path,
      mode: "100644" as const,
      content: bytes(
        path === "package.json" ? '{"name":"fixture","scripts":{"test":"vitest run"}}' : "fixed\n",
      ),
    }));
    const result = materializeReleaseArtifacts({
      materializerVersion: version,
      entries: [...entries, ...extra],
    });
    expect(result.ok && result.digest).toBe(stored);
  });

  it("CANDIDATE-U-PKBIN-038: 参照先の照合は省略・誤配線・対応の入れ替えを検出する", () => {
    // The JSON settings hold no module references, and the swapped mapping rejects their directories.
    const files = PACK_REFERENCE_FIXTURE.filter((file) => !file.source.endsWith(".json"));
    const render = (pairs: readonly PackArtifactPair[]): Map<string, string> => {
      const renderer = createPackArtifactRenderer({ treePaths: movedTree, pairs });
      return new Map(
        files.map((file) => {
          const pair = { sourcePath: file.source, artifactPath: file.c1 };
          const result = renderer.render(pair, bytes(file.before));
          if (!result.ok) throw new Error(JSON.stringify(result.reasons));
          return [file.c1, textOf(result.bytes)] as const;
        }),
      );
    };
    const expected = referenceTargets(
      new Map(files.map((file) => [file.c1, file.after ?? file.before])),
    );
    const unresolved = (lines: readonly string[]): string[] =>
      lines.filter((line) => line.includes("-> unresolved"));
    expect(unresolved(expected)).toHaveLength(1);
    const projected = render(movedPairs);
    expect(referenceTargets(projected)).toEqual(expected);

    const run = `${S}/pkref-run.mjs`;
    const omitted = new Map(projected).set(run, 'import "../../src/pkref-a.ts";\n');
    expect(referenceTargets(omitted)).not.toEqual(expected);

    const miswired = new Map(projected).set(run, 'import "../src/pkref-b.ts";\n');
    expect(unresolved(referenceTargets(miswired))).toEqual(unresolved(expected));
    expect(referenceTargets(miswired)).not.toEqual(expected);

    const swap = new Map([
      [`dev/${S}/pkref-run.mjs`, `${S}/pkref-legacy.js`],
      [`dev/${S}/pkref-legacy.js`, `${S}/pkref-run.mjs`],
    ]);
    const swapped = render(
      movedPairs.map((pair) => ({
        ...pair,
        artifactPath: swap.get(pair.sourcePath) ?? pair.artifactPath,
      })),
    );
    expect(unresolved(referenceTargets(swapped))).toEqual(unresolved(expected));
    expect(referenceTargets(swapped)).not.toEqual(expected);
  });
});
