import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BunRetirementError,
  classifyTrackedSurface,
  collectFinalRetirementSurfaceInventory,
  verifyFinalRetirementSurfaces,
} from "../src/lint/bun-final-retirement.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const BUN_RUNTIME = ["b", "un"].join("");

describe("CAND-NODEBOOT-208 final Bun retirement", () => {
  it("U-PACKBUN-006: independently keeps synthetic production Bun surfaces Red", () => {
    const syntheticProduction = [
      ["src/state-db/index.ts", `import "${BUN_RUNTIME}:sqlite";`],
      ["package.json", `"build": "${BUN_RUNTIME} build src/cli.ts --compile"`],
      [".claude/hooks/launch.ts", `#!/usr/bin/env ${BUN_RUNTIME}`],
      ["src/runtime/runner.ts", `spawn("${BUN_RUNTIME}", ["run", "src/cli.ts"])`],
    ] as const;
    expect(syntheticProduction.map(([path, line]) => classifyTrackedSurface(path, line))).toEqual([
      "reachable_production",
      "reachable_production",
      "reachable_production",
      "reachable_production",
    ]);
    // A deletion/allowlist mutation must not turn the independent oracle into
    // a clean result: every synthetic production surface remains classified.
    expect(syntheticProduction).toHaveLength(4);
    expect(
      syntheticProduction.some(
        ([path, line]) => classifyTrackedSurface(path, line) !== "reachable_production",
      ),
    ).toBe(false);
  });

  it("U-PACKBUN-006: path-only lockfile evidence is production and unknown paths fail closed", () => {
    expect(classifyTrackedSurface("bun.lock", "", true)).toBe("reachable_production");
    expect(classifyTrackedSurface("bun.lockb", "", true)).toBe("reachable_production");
    expect(classifyTrackedSurface("dev/scripts/bun", "", true)).toBe("reachable_production");
    expect(classifyTrackedSurface("dev/tests/fixture.bin", "", true)).toBe("indeterminate");
  });

  it("U-PACKBUN-006: runtime launcher tests cannot hide an executable Bun path", () => {
    expect(
      classifyTrackedSurface(
        "dev/tests/runner.test.ts",
        `spawn("${BUN_RUNTIME}", ["run", "src/cli.ts"]);`,
      ),
    ).toBe("reachable_production");
  });

  it("U-PACKBUN-006: no test or fixture path name retains a Bun launch written as code", () => {
    // PLAN-L7-530 §3: the path name alone never retains a line. Support helpers,
    // arbitrary test files and vendor code launching Bun are reachable.
    const executable = [
      ["dev/tests/support/runner.ts", `spawnSync("${BUN_RUNTIME}", ["run", "src/cli.ts"]);`],
      ["dev/tests/e2e.test.ts", `execFileSync("${BUN_RUNTIME}", ["x", "vitest"]);`],
      ["vendor/lib/launch.ts", `spawn("${BUN_RUNTIME}x", ["tsx"]);`],
      ["dev/tests/support/db.ts", `import { Database } from "${BUN_RUNTIME}:sqlite";`],
    ] as const;
    for (const [path, line] of executable)
      expect(classifyTrackedSurface(path, line), path).toBe("reachable_production");
    // The same launch quoted as oracle data (a string literal) stays a retained fixture.
    expect(
      classifyTrackedSurface(
        "dev/tests/e2e.test.ts",
        `{ text: 'spawnSync("${BUN_RUNTIME}", [cliPath]);' },`,
      ),
    ).toBe("retained_fixture");
    // A template-literal interpolation is code again, so a launch inside `${...}`
    // is reachable, while a launch in a line comment or block comment is not.
    expect(
      classifyTrackedSurface(
        "dev/tests/support/runner.ts",
        'const out = `${spawnSync("' + BUN_RUNTIME + '", [cli]).stdout}`;',
      ),
    ).toBe("reachable_production");
    expect(
      classifyTrackedSurface(
        "dev/tests/support/runner.ts",
        `// spawnSync("${BUN_RUNTIME}", [cli]) was the legacy launcher`,
      ),
    ).toBe("retained_fixture");
    expect(
      classifyTrackedSurface(
        "dev/tests/support/runner.ts",
        `/* spawn("${BUN_RUNTIME}", ["run"]) */ run(process.execPath);`,
      ),
    ).toBe("retained_fixture");
  });

  it("U-PACKBUN-006: independent admission oracle rejects a reachable surface", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-bun-surface-oracle-"));
    try {
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(
        join(root, "src", "runner.ts"),
        `spawn("${BUN_RUNTIME}", ["run", "src/cli.ts"]);\n`,
      );
      writeFileSync(join(root, "bun.lock"), Buffer.from([4, 5, 6]));
      writeFileSync(join(root, "bun.lockb"), Buffer.from([0, 1, 2, 3]));
      execFileSync("git", ["init", "-q", root]);
      execFileSync("git", ["-C", root, "config", "user.email", "test@example.invalid"]);
      execFileSync("git", ["-C", root, "config", "user.name", "UT-TDD test"]);
      execFileSync("git", ["-C", root, "add", "."]);
      execFileSync("git", ["-C", root, "commit", "-qm", "synthetic reachable Bun surface"]);
      const surfaces = collectFinalRetirementSurfaceInventory(root);
      expect(surfaces).toHaveLength(3);
      expect(surfaces).toEqual(
        expect.arrayContaining([
          { path: "bun.lock", symbol: "path:bun.lock", classification: "reachable_production" },
          { path: "bun.lockb", symbol: "path:bun.lockb", classification: "reachable_production" },
          {
            path: "src/runner.ts",
            symbol: "line:1:bun",
            classification: "reachable_production",
          },
        ]),
      );
      expect(() => verifyFinalRetirementSurfaces(root, surfaces)).toThrow(
        new BunRetirementError("reachable_bun_surface"),
      );
    } finally {
      removeTestTree(root);
    }
  });

  it("U-PACKBUN-006: independently rejects an indeterminate inventory surface", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-bun-indeterminate-oracle-"));
    try {
      mkdirSync(join(root, "tests"), { recursive: true });
      writeFileSync(join(root, "tests", "fixture.txt"), `${BUN_RUNTIME}\n`);
      execFileSync("git", ["init", "-q", root]);
      execFileSync("git", ["-C", root, "config", "user.email", "test@example.invalid"]);
      execFileSync("git", ["-C", root, "config", "user.name", "UT-TDD test"]);
      execFileSync("git", ["-C", root, "add", "."]);
      execFileSync("git", ["-C", root, "commit", "-qm", "synthetic indeterminate Bun surface"]);
      const surfaces = collectFinalRetirementSurfaceInventory(root);
      expect(surfaces).toEqual([
        {
          path: ["tests", "fixture.txt"].join("/"),
          symbol: "line:1:bun",
          classification: "indeterminate",
        },
      ]);
      expect(() => verifyFinalRetirementSurfaces(root, surfaces)).toThrow(
        new BunRetirementError("indeterminate_bun_surface"),
      );
    } finally {
      removeTestTree(root);
    }
  });
});
