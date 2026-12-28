import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { selectPackBuildInputs } from "../src/setup/pack-build-inputs.ts";
import { copyPackBuildInputs } from "./support/pack-build-input-fixture.ts";
import {
  FIXTURE_PACK_BUILD_INPUT_C1_NAMES,
  projectedBuildInputMappings,
} from "./support/pack-build-inputs-wiring-oracle.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// #2868: the fixture helper must read a moved source tree and still write the Pack (C1) names.
describe("copyPackBuildInputs placements", () => {
  it.each([
    ["before the move", FIXTURE_PACK_BUILD_INPUT_C1_NAMES.map((c1Name) => [c1Name, c1Name])],
    [
      "after the move",
      projectedBuildInputMappings().map(({ sourcePath, c1Name }) => [sourcePath, c1Name]),
    ],
  ])("copies each input to its Pack name from a source tree %s", (_label, mappings) => {
    const source = mkdtempSync(join(tmpdir(), "pkbin-fixture-src-"));
    const target = mkdtempSync(join(tmpdir(), "pkbin-fixture-dst-"));
    try {
      const pairs = mappings as [string, string][];
      for (const [sourcePath] of pairs) {
        mkdirSync(dirname(join(source, sourcePath)), { recursive: true });
        writeFileSync(join(source, sourcePath), `body of ${sourcePath}\n`);
      }
      const sourcePaths = pairs.map(([sourcePath]) => sourcePath);
      const selection = selectPackBuildInputs(sourcePaths);
      if (!selection.ok) throw new Error(JSON.stringify(selection.reasons));
      copyPackBuildInputs(source, target, sourcePaths);
      for (const { sourcePath, c1Name } of selection.mappings) {
        expect(existsSync(join(target, c1Name)), c1Name).toBe(true);
        expect(readFileSync(join(target, c1Name), "utf8")).toBe(`body of ${sourcePath}\n`);
      }
    } finally {
      removeTestTree(source);
      removeTestTree(target);
    }
  });
});
