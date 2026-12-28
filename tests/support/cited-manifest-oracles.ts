import { expect, it } from "vitest";
import { type CitedPlacement, NEW_TESTS, OLD_TESTS, withCitedTree } from "./cited-evidence-tree.ts";

interface CitedManifestSubject {
  gate: string;
  /** manifest が引用する path の全件。先頭は command の evidence_path と同じ path とする。 */
  cited: readonly string[];
  /** command の evidence_path を差し替えた manifest を、`root` を repo root として検査する。 */
  analyze: (root: string, commandPath: string) => { ok: boolean; violations: string[] };
}

/** G8 / G9 / G10 の evidence manifest が引用する旧 path の扱い (layer-gate-transition.md §2) を固定する。 */
export function registerCitedManifestOracles({ gate, cited, analyze }: CitedManifestSubject): void {
  const commandPath = cited[0] ?? "";
  const coveragePath = cited.find((path) => path !== commandPath) ?? "";
  const check = (placement: CitedPlacement, omit: readonly string[] = [], path = commandPath) =>
    withCitedTree({ cited: [...cited, "a"], placement, omit }, (root) => analyze(root, path));

  it(`CANDIDATE-U-LGTRANS-011: ${gate} manifest citing old paths passes in both placements`, () => {
    const old = check("old");
    expect(old.violations).toEqual([]);
    expect(old.ok).toBe(true);
    expect(check("new")).toEqual(old);
  });

  it(`CANDIDATE-U-LGTRANS-011: ${gate} manifest fails for a citation missing from both placements`, () => {
    const command = check("new", [commandPath]).violations;
    expect(command.some((v) => v.endsWith("evidence_path missing"))).toBe(true);
    const coverage = check("new", [coveragePath]).violations;
    expect(coverage).toHaveLength(1);
    expect(coverage[0]).toMatch(/path missing: /);
    expect(coverage[0]?.endsWith(coveragePath)).toBe(true);
  });

  it(`CANDIDATE-U-LGTRANS-011: ${gate} manifest may not cite the moved path directly`, () => {
    const moved = `${NEW_TESTS}${commandPath.slice(OLD_TESTS.length)}`;
    const { violations } = check("new", [], moved);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.endsWith("evidence_path prefix not allowed")).toBe(true);
  });

  it(`CANDIDATE-U-LGTRANS-011: ${gate} manifest rejects a citation that leaves the repo before it is placed`, () => {
    const { violations } = check("new", [], `${OLD_TESTS}../../a`);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.endsWith("evidence_path missing")).toBe(true);
  });
}
