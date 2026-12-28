import { describe, expect, it } from "vitest";
import { codemodEntryKind } from "../src/github/design-protection-restructure-codemod.ts";
import { dualRootDirs } from "../src/shared/dual-root-docs.ts";

/* 移動 PR の gate は移動後の code で動くが、pin の入口は移動前の tree の path を指す。
 * path は dualRootDirs から組み、再編の変換を受けても両方の配置を検査する。 */
const SCRIPT_ROOTS = dualRootDirs("scripts");

describe("codemod の入口の判定は移動の前後で変わらない (Issue #2868)", () => {
  it("移動前と移動後の root は別の名前である", () => {
    expect(new Set(SCRIPT_ROOTS).size).toBe(2);
  });

  it.each([...SCRIPT_ROOTS])("%s の内部入口を受け付け、人が使う入口を拒む", (root) => {
    expect(codemodEntryKind(`${root}/codemod-restructure-internal.mjs`)).toBe("internal");
    expect(codemodEntryKind(`${root}/fixture-codemod.mjs`)).toBe("other");
    expect(codemodEntryKind(`${root}/codemod-restructure.mjs`)).toBe("rejected");
  });

  it.each([
    "src/codemod-restructure-internal.mjs",
    "codemod-restructure-internal.mjs",
    "product/scripts/codemod-restructure-internal.mjs",
    "scripts-old/codemod-restructure-internal.mjs",
  ])("scripts の外の %s を拒む", (path) => {
    expect(codemodEntryKind(path)).toBe("rejected");
  });
});
