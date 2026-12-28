import { describe, expect, it } from "vitest";
import { analyzeHarnessDocs } from "./support/runtime-portability-docs.ts";

const VALID_SCRIPTS: Record<string, string> = {
  build: "node dev/scripts/build-node.mjs",
  test: "vitest run",
  "test:fast":
    "vitest run --exclude dev/tests/cli-surface.test.ts --exclude dev/tests/projection-writer.test.ts",
  "test:db":
    "vitest run dev/tests/db-projection-ingestion.test.ts dev/tests/projection-writer.test.ts",
  "test:cli": "vitest run dev/tests/cli-surface.test.ts dev/tests/runtime-hook-entrypoints.test.ts",
  "test:node-fallback":
    "vitest run dev/tests/state-db.test.ts dev/tests/runtime-portability.test.ts",
  typecheck: "tsc --noEmit",
};

function packageJson(scripts: Record<string, string>) {
  return {
    path: "package.json",
    text: JSON.stringify({
      type: "module",
      bin: "./src/cli.ts",
      engines: { node: "24" },
      scripts,
    }),
  };
}

const TSCONFIG = {
  path: "tsconfig.json",
  text: JSON.stringify({ compilerOptions: { strict: true, types: ["node"] } }),
};

const locate = (docs: { path: string; text: string }[]): string[] =>
  analyzeHarnessDocs(docs).violations.map(
    (violation) => `${violation.path}:${violation.line}:${violation.rule}`,
  );

describe("runtime-portability findings", () => {
  it("accepts the complete set of package test lanes", () => {
    expect(locate([packageJson(VALID_SCRIPTS), TSCONFIG])).toEqual([]);
  });

  it.each([
    ["test:fast", "package-missing-fast-test-lane"],
    ["test:db", "package-missing-db-test-lane"],
    ["test:cli", "package-missing-cli-test-lane"],
    ["test:node-fallback", "package-missing-node-fallback-smoke"],
  ])("requires the runner and every named file in %s", (lane, rule) => {
    const command = VALID_SCRIPTS[lane] ?? "";
    const files = command.match(/(?:dev\/)?tests\/\S+/g) ?? [];
    expect(files).toHaveLength(2);
    const broken = [
      command.replace("vitest run", "echo"),
      ...files.map((file) => command.replace(file, "")),
    ];
    for (const script of broken) {
      const docs = [packageJson({ ...VALID_SCRIPTS, [lane]: script }), TSCONFIG];
      expect(locate(docs)).toEqual([`package.json:1:${rule}`]);
    }
  });

  it("reports package and tsconfig findings in a fixed order", () => {
    expect(
      locate([
        { path: "package.json", text: "{}" },
        { path: "tsconfig.json", text: "{}" },
      ]),
    ).toEqual([
      "package.json:1:package-missing-esm",
      "package.json:1:package-missing-node-engine",
      "package.json:1:package-missing-compiled-build",
      "package.json:1:package-bin-not-source-cli",
      "package.json:1:package-missing-typecheck",
      "package.json:1:package-missing-vitest-full-suite",
      "package.json:1:package-missing-fast-test-lane",
      "package.json:1:package-missing-db-test-lane",
      "package.json:1:package-missing-cli-test-lane",
      "package.json:1:package-missing-node-fallback-smoke",
      "tsconfig.json:1:tsconfig-not-strict",
      "tsconfig.json:1:tsconfig-missing-node-types",
    ]);
    expect(locate([])).toEqual([
      "package.json:1:package-json-invalid",
      "tsconfig.json:1:tsconfig-invalid",
    ]);
  });

  it("points git-hook and wrapper findings at the offending line", () => {
    const python = "#!/usr/bin/env bash\n\npython3 scan.py\n";
    const locations = locate([
      packageJson(VALID_SCRIPTS),
      TSCONFIG,
      { path: "dev/scripts/git-hooks/pre-push", text: python },
      { path: "dev/scripts/git-hooks/secret-scan-diff.ts", text: "export {};" },
      { path: "dev/scripts/ut-tdd", text: python },
    ]);
    expect(locations).toEqual([
      "dev/scripts/git-hooks/pre-push:3:git-hook-entrypoint-python",
      "dev/scripts/git-hooks/pre-push:1:git-hook-entrypoint-not-thin",
      "dev/scripts/git-hooks/secret-scan-diff.ts:1:git-hook-scanner-not-reusing-core",
      "dev/scripts/ut-tdd:1:script-wrapper-not-thin",
      "dev/scripts/ut-tdd:3:script-wrapper-python",
    ]);
  });

  it("reports source findings in the order of the checks, with their lines", () => {
    const legacy = ["HE", "LIX_BIN"].join("");
    const home = ["", "home", "someone"].join("/");
    const text = ["", 'spawnSync("bash", []);', `const a = "${home}";`, `env.${legacy};`].join(
      "\n",
    );
    expect(locate([packageJson(VALID_SCRIPTS), TSCONFIG, { path: "src/x.py", text }])).toEqual([
      "src/x.py:1:core-non-typescript-file",
      "src/x.py:1:disallowed-runtime-language",
      "src/x.py:2:source-shell-runtime",
      "src/x.py:3:local-absolute-path",
      "src/x.py:4:legacy-runtime-marker",
    ]);
  });
});
