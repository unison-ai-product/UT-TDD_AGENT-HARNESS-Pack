import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { reportPlacementDrift } from "../src/placement/placement-drift.ts";
import { resolvePlacementRegistry } from "../src/placement/placement-registry.ts";
import {
  TARGET_PLACEMENT_ROWS,
  TRANSITIONAL_PLACEMENT_ROWS,
} from "../src/schema/file-placement.ts";

/* target-placement-registry.md §6 段階 3 の判定。guard と doctor が使う解決口を、実 repo の行で確かめる。 */
const registry = (isIgnored?: (path: string) => boolean) => {
  const resolved = resolvePlacementRegistry(isIgnored);
  if (!resolved) throw new Error("placement registry is unavailable");
  return resolved;
};
const statusOf = (path: string) => registry().classify(path).status;
/** 動かした移動元の path。旧 path の参照を残さないよう分割して組み立てる。 */
const movedSource = (...parts: string[]) => parts.join("/");

describe("placement path rules (stage 3)", () => {
  it("目標構造の行と経過措置の行の下は深さによらず placed", () => {
    for (const path of [
      "dev/tests/anything/x.test.ts",
      "dev/scripts/x.mjs",
      "dev/vitest.config.ts",
      "dev/docs/design/harness/L6-function-design/x.md",
      "dev/docs/governance/new/x.md",
      "product/parts/skills/a/SKILL.md",
      "src/placement/a/b/c.ts",
      "src/cli.ts",
      "docs/reference/x.md",
    ])
      expect({ path, status: statusOf(path) }).toEqual({ path, status: "placed" });
  });

  it("governed root の中の未知の directory と file は、候補なしの unplaced", () => {
    for (const path of [
      "dev/newdir/x.ts",
      "dev/x.ts",
      "dev/docs/unknown/x.md",
      "product/newdir/x.md",
      "product/x.md",
      "product/parts/unknown/x.md",
      "docs/scratch-notes/x.md",
      "docs/new-root-file.md",
    ])
      expect({ path, ...registry().classify(path) }).toEqual({
        path,
        status: "unplaced",
        suggestedPaths: [],
      });
  });

  it("動かした移動元は unplaced で、移動先を候補に返し、候補は placed になる", () => {
    const cases = [
      [movedSource("tests", "x.test.ts"), "dev/tests/x.test.ts"],
      [movedSource("scripts", "x.mjs"), "dev/scripts/x.mjs"],
      [movedSource("docs", "governance", "x.md"), "dev/docs/governance/x.md"],
      [
        movedSource("docs", "test-design", "harness", "L9-x.md"),
        "dev/docs/test-design/harness/L10-system/L10-x.md",
      ],
    ] as const;
    for (const [from, to] of cases) {
      expect(registry().classify(from)).toEqual({ status: "unplaced", suggestedPaths: [to] });
      expect(statusOf(to)).toBe("placed");
    }
  });

  it("governed root の外と ignore 対象は outside-governed", () => {
    expect(statusOf("README.md")).toBe("outside-governed");
    expect(statusOf(".ut-tdd/x.json")).toBe("outside-governed");
    expect(statusOf(movedSource("skills", "a", "SKILL.md"))).toBe("outside-governed");
    expect(registry(() => true).classify("dev/newdir/x.md").status).toBe("outside-governed");
  });

  it("大文字小文字は正規形で照合する", () => {
    expect(statusOf("Dev/Tests/x.test.ts")).toBe("placed");
    expect(statusOf("SRC/cli.ts")).toBe("placed");
    expect(statusOf("Dev/NewDir/x.ts")).toBe("unplaced");
  });

  it("排他: 置き場の行どうしは祖先・子孫の関係に無い", () => {
    const paths = [
      ...new Set([
        ...TARGET_PLACEMENT_ROWS.filter((row) => row.placementClass !== "tool-root").map(
          (row) => row.target,
        ),
        ...TRANSITIONAL_PLACEMENT_ROWS.map((row) => row.path),
      ]),
    ];
    for (const a of paths.filter((path) => path.endsWith("/")))
      for (const b of paths) if (a !== b) expect(b.startsWith(a), `${a} / ${b}`).toBe(false);
  });

  it("実 repo: tracked file はすべて placed か outside-governed (行が実 tree と一致する)", () => {
    const out = execFileSync("git", ["ls-files", "-z"], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    const files = out.split("\0").filter((path) => path.length > 0);
    expect(files.length).toBeGreaterThan(0);
    // doctor の file-placement と同じ判定。旧 path に残せるのは hook の入口の 2 本だけ (repository-placement.md §4.1)。
    const report = reportPlacementDrift({ trackedFiles: files, registry: registry() });
    expect(report).toEqual({ findings: [], registryAvailable: true });
  });
});
