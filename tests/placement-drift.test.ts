import { describe, expect, it } from "vitest";
import {
  fakeRegistry,
  loadPlacement,
  type PlacementRegistryPort,
} from "./support/placement-guard-fixtures.ts";

/*
 * Green (Issue #2339, L6 placement-guard, L7 CANDIDATE-U-PLACEGUARD-011..016).
 * Hook wiring / doctor registration parts (006 audit, 007 exit code, 016 (ii)) stay in the wiring slice.
 */

interface Finding {
  kind: "misplaced";
  path: string;
  suggestedPaths: readonly string[];
}
interface DriftApi {
  reportPlacementDrift(input: {
    trackedFiles: readonly string[];
    registry: PlacementRegistryPort;
  }): {
    findings: Finding[];
    registryAvailable: boolean;
  };
  checkFilePlacement(input: { trackedFiles: readonly string[]; registry: PlacementRegistryPort }): {
    ok: boolean;
    messages: string[];
  };
}
const load = () => loadPlacement<DriftApi>("placement-drift");

describe("placement drift report (b)", () => {
  it("CANDIDATE-U-PLACEGUARD-011: only unplaced tracked files are reported, sorted", async () => {
    const api = await load();
    const r = api.reportPlacementDrift({
      trackedFiles: [
        "misc/other.txt",
        "docs/design/harness/a.md",
        "src/b.ts",
        "misc/loose.txt",
        ".ut-tdd/state/x.json",
      ],
      registry: fakeRegistry(),
    });
    expect(r.findings.map((f) => f.path)).toEqual(["misc/loose.txt", "misc/other.txt"]);
    expect(r.findings.every((f) => f.kind === "misplaced")).toBe(true);
    expect(r.findings[1]?.suggestedPaths).toEqual(["dev/other.txt"]);
  });

  it("CANDIDATE-U-PLACEGUARD-012: paths absent from trackedFiles are never reported", async () => {
    const api = await load();
    const r = api.reportPlacementDrift({
      trackedFiles: ["docs/design/harness/a.md"],
      registry: fakeRegistry(),
    });
    expect(r.findings).toHaveLength(0);
  });

  it("CANDIDATE-U-PLACEGUARD-013: registry failure is flagged and not counted as placed", async () => {
    const api = await load();
    const r = api.reportPlacementDrift({
      trackedFiles: ["misc/loose.txt", "src/b.ts"],
      registry: fakeRegistry({ throwOn: (p) => p === "src/b.ts" }),
    });
    expect(r.registryAvailable).toBe(false);
  });

  it("CANDIDATE-U-PLACEGUARD-014: drift is warned but never fail-closes", async () => {
    const api = await load();
    const input = {
      trackedFiles: ["misc/other.txt", "misc/loose.txt", "docs/scratch-notes/x.md", "src/a.ts"],
      registry: fakeRegistry(),
    };
    const r = api.checkFilePlacement(input);
    expect(r.ok).toBe(true);
    expect(r.messages).toEqual(
      expect.arrayContaining([
        "file-placement - warning: misplaced:docs/scratch-notes/x.md",
        "file-placement - warning: misplaced:misc/loose.txt",
        "file-placement - warning: misplaced:misc/other.txt",
        "file-placement - misplaced=3",
      ]),
    );
    expect(api.checkFilePlacement(input)).toEqual(r);
  });

  it("CANDIDATE-U-PLACEGUARD-015: no drift reports OK", async () => {
    const api = await load();
    const r = api.checkFilePlacement({ trackedFiles: ["src/a.ts"], registry: fakeRegistry() });
    expect(r.ok).toBe(true);
    expect(r.messages).toContain("file-placement - OK (misplaced=0)");
    expect(r.messages.some((m) => m.includes("warning"))).toBe(false);
  });

  it("CANDIDATE-U-PLACEGUARD-016: unreadable registry warns, is ok:true and never reports misplaced=0 OK", async () => {
    const api = await load();
    const r = api.checkFilePlacement({
      trackedFiles: ["src/a.ts"],
      registry: fakeRegistry({ throwOn: () => true }),
    });
    expect(r.ok).toBe(true);
    expect(r.messages).toContain("file-placement - warning: registry-unavailable");
    expect(r.messages.some((m) => m.includes("OK (misplaced=0)"))).toBe(false);
  });
});
