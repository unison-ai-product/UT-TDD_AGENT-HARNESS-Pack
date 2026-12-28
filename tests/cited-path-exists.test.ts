import { describe, expect, it } from "vitest";
import { citedPathExists } from "../src/shared/design-root.ts";
import { OLD_TESTS, withCitedTree } from "./support/cited-evidence-tree.ts";

const MOVED = [`${OLD_TESTS}a.test.ts`, ["docs", "governance", "a.md"].join("/")];
const FIXED = "src/a.ts";

describe("existence of a path cited by a record", () => {
  it.each([
    "old",
    "new",
  ] as const)("CANDIDATE-U-LGTRANS-010: a cited path resolves in the %s placement", (placement) => {
    withCitedTree({ cited: [...MOVED, FIXED], placement }, (root) => {
      for (const path of [...MOVED, FIXED]) expect(citedPathExists(root, path)).toBe(true);
    });
  });

  it("CANDIDATE-U-LGTRANS-010: a cited path missing from both placements does not exist", () => {
    withCitedTree({ cited: ["package.json"], placement: "old" }, (root) => {
      for (const path of [...MOVED, FIXED]) expect(citedPathExists(root, path)).toBe(false);
    });
  });
});
