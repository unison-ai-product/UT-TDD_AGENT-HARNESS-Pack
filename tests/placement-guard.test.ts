import { describe, expect, it } from "vitest";
import {
  fakeRegistry,
  loadPlacement,
  type PlacementRegistryPort,
} from "./support/placement-guard-fixtures.ts";

/*
 * Green (Issue #2339, L6 placement-guard, L7 CANDIDATE-U-PLACEGUARD-001..010).
 * Hook wiring / doctor registration parts (006 audit, 007 exit code, 016 (ii)) stay in the wiring slice.
 */

interface Decision {
  decision: "pass" | "deny";
  reason: string;
  message: string;
  [key: string]: unknown;
}
interface WritesDecision extends Decision {}
interface GuardApi {
  evaluatePlacementWrite(input: {
    targetPath: string;
    targetExists: boolean;
    registry: PlacementRegistryPort;
    overrideReason: string | null;
  }): Decision;
  evaluatePlacementWrites(input: {
    targets: readonly { targetPath: string; targetExists: boolean }[];
    registry: PlacementRegistryPort;
    overrideReason: string | null;
  }): WritesDecision;
}

const load = () => loadPlacement<GuardApi>("placement-guard");
const NEW_BAD = "docs/scratch-notes/x.md";

describe("placement guard (a)", () => {
  it("CANDIDATE-U-PLACEGUARD-001: unplaced new file is denied with the path and no rewrite target", async () => {
    const api = await load();
    const r = api.evaluatePlacementWrite({
      targetPath: NEW_BAD,
      targetExists: false,
      registry: fakeRegistry(),
      overrideReason: null,
    });
    expect(r).toMatchObject({ decision: "deny", reason: "unplaced" });
    expect(r.message).toContain(NEW_BAD);
    expect(r).not.toHaveProperty("updatedInput");
  });

  it("CANDIDATE-U-PLACEGUARD-002: deny shows every suggested path (sorted) or says to add a rule", async () => {
    const api = await load();
    const two = api.evaluatePlacementWrite({
      targetPath: "docs/two/x.md",
      targetExists: false,
      registry: fakeRegistry(),
      overrideReason: null,
    });
    expect(two.message.indexOf("a/x.md")).toBeGreaterThan(-1);
    expect(two.message.indexOf("b/x.md")).toBeGreaterThan(two.message.indexOf("a/x.md"));
    const none = api.evaluatePlacementWrite({
      targetPath: "docs/scratch-notes/y.md",
      targetExists: false,
      registry: fakeRegistry(),
      overrideReason: null,
    });
    expect(none.decision).toBe("deny");
    expect(none.message).toContain("registry");
    expect(none.message).toContain("marker");
    expect(none.message).not.toContain("docs/design/harness/");
  });

  it("CANDIDATE-U-PLACEGUARD-003: existing file passes without consulting the registry", async () => {
    const api = await load();
    const calls: string[] = [];
    const r = api.evaluatePlacementWrite({
      targetPath: NEW_BAD,
      targetExists: true,
      registry: fakeRegistry({ calls }),
      overrideReason: null,
    });
    expect(r).toMatchObject({ decision: "pass", reason: "existing-file" });
    expect(calls).toHaveLength(0);
  });

  it("CANDIDATE-U-PLACEGUARD-004: outside governed roots passes", async () => {
    const api = await load();
    for (const p of [".ut-tdd/state/x.json", "scratchpad/n.md", "node_modules/x/y.js"]) {
      const r = api.evaluatePlacementWrite({
        targetPath: p,
        targetExists: false,
        registry: fakeRegistry(),
        overrideReason: null,
      });
      expect(r).toMatchObject({ decision: "pass", reason: "outside-governed" });
    }
  });

  it("CANDIDATE-U-PLACEGUARD-005: placed new file passes with empty message", async () => {
    const api = await load();
    const r = api.evaluatePlacementWrite({
      targetPath: "docs/design/harness/new.md",
      targetExists: false,
      registry: fakeRegistry(),
      overrideReason: null,
    });
    expect(r).toMatchObject({ decision: "pass", reason: "placed", message: "" });
  });

  it("CANDIDATE-U-PLACEGUARD-006: override needs a non-blank reason", async () => {
    const api = await load();
    const run = (overrideReason: string | null) =>
      api.evaluatePlacementWrite({
        targetPath: NEW_BAD,
        targetExists: false,
        registry: fakeRegistry(),
        overrideReason,
      });
    expect(run("hotfix の一時置き")).toMatchObject({ decision: "pass", reason: "override" });
    for (const blank of ["", "  \n\t ", null])
      expect(run(blank)).toMatchObject({ decision: "deny", reason: "unplaced" });
  });

  it("CANDIDATE-U-PLACEGUARD-007: registry failure is fail-open and never throws", async () => {
    const api = await load();
    const broken = fakeRegistry({ throwOn: () => true });
    const r = api.evaluatePlacementWrite({
      targetPath: NEW_BAD,
      targetExists: false,
      registry: broken,
      overrideReason: null,
    });
    expect(r).toMatchObject({ decision: "pass", reason: "registry-unavailable" });
    const missing = api.evaluatePlacementWrite({
      targetPath: NEW_BAD,
      targetExists: false,
      registry: undefined as unknown as PlacementRegistryPort,
      overrideReason: null,
    });
    expect(missing).toMatchObject({ decision: "pass", reason: "registry-unavailable" });
  });

  it("CANDIDATE-U-PLACEGUARD-008: empty target passes; function is pure", async () => {
    const api = await load();
    const calls: string[] = [];
    const empty = api.evaluatePlacementWrite({
      targetPath: "",
      targetExists: false,
      registry: fakeRegistry({ calls }),
      overrideReason: null,
    });
    expect(empty).toMatchObject({ decision: "pass", reason: "no-target" });
    expect(calls).toHaveLength(0);
    const input = {
      targetPath: NEW_BAD,
      targetExists: false,
      registry: fakeRegistry(),
      overrideReason: null as string | null,
    };
    const snapshot = JSON.stringify({ ...input, registry: undefined });
    const a = api.evaluatePlacementWrite(input);
    process.env.UT_TDD_ALLOW_FOREIGN_EDIT = "1";
    const b = api.evaluatePlacementWrite(input);
    delete process.env.UT_TDD_ALLOW_FOREIGN_EDIT;
    expect(b).toEqual(a);
    expect(JSON.stringify({ ...input, registry: undefined })).toBe(snapshot);
  });

  it("CANDIDATE-U-PLACEGUARD-009: multiple targets list every denied target", async () => {
    const api = await load();
    const r = api.evaluatePlacementWrites({
      targets: [
        { targetPath: "docs/design/harness/ok.md", targetExists: false },
        { targetPath: "misc/loose.txt", targetExists: false },
        { targetPath: "misc/other.txt", targetExists: false },
      ],
      registry: fakeRegistry(),
      overrideReason: null,
    });
    expect(r.decision).toBe("deny");
    expect(r.message).toContain("misc/loose.txt");
    expect(r.message).toContain("misc/other.txt");
    expect(r.message).not.toContain("docs/design/harness/ok.md");
  });

  it("CANDIDATE-U-PLACEGUARD-010: zero targets, duplicates and order do not change the result", async () => {
    const api = await load();
    const registry = fakeRegistry();
    expect(
      api.evaluatePlacementWrites({ targets: [], registry, overrideReason: null }),
    ).toMatchObject({ decision: "pass", reason: "no-target" });
    const a = { targetPath: "misc/loose.txt", targetExists: false };
    const b = { targetPath: "misc/other.txt", targetExists: false };
    const dup = api.evaluatePlacementWrites({ targets: [a, a, b], registry, overrideReason: null });
    const once = api.evaluatePlacementWrites({ targets: [a, b], registry, overrideReason: null });
    const rev = api.evaluatePlacementWrites({ targets: [b, a], registry, overrideReason: null });
    expect(dup).toEqual(once);
    expect(rev).toEqual(once);
  });
});
