import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeAssetDrift, loadAssetDriftInput } from "../src/lint/asset-drift.ts";
import {
  BunRetirementError,
  collectFinalRetirementSurfaceInventory,
  verifyFinalRetirementSurfaces,
} from "../src/lint/bun-final-retirement.ts";
import { LEGACY_SOURCE_REPO } from "../src/lint/personal-path.ts";
import { analyzeRuntimePortability } from "../src/lint/runtime-portability.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// token は production 定数から独立させ、実行時に連結する (リテラルを残さない)。
const legacyName = ["he", "lix"].join("");
const bunName = ["b", "un"].join("");
const legacyEnv = `${legacyName.toUpperCase()}_HOME`;

function assetDriftWith(relPath: string, text: string) {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-retinv-"));
  try {
    mkdirSync(join(root, "docs", "skills"), { recursive: true });
    writeFileSync(join(root, "docs", "skills", "base.md"), "name: base");
    const file = join(root, relPath);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return analyzeAssetDrift(loadAssetDriftInput(root));
  } finally {
    removeTestTree(root);
  }
}

describe("legacy token inventory (FR-026 / AC-036(a), module-drift.md §3.2)", () => {
  it("CANDIDATE-U-RETINV-001: Bun spawn in src/ fails runtime-portability", () => {
    const r = analyzeRuntimePortability([
      { path: "src/retinv-new.ts", text: `spawnSync("${bunName}", ["x"]);` },
    ]);
    expect(r.ok).toBe(false);
    expect(r.violations.map((v) => v.rule)).toContain("bun-runtime-spawn");
  });

  it("CANDIDATE-U-RETINV-002: legacy runtime env token in src/ fails runtime-portability", () => {
    const r = analyzeRuntimePortability([
      { path: "src/retinv-env.ts", text: `const home = process.env.${legacyEnv};` },
    ]);
    expect(r.ok).toBe(false);
    expect(r.violations.map((v) => v.rule)).toContain("legacy-runtime-marker");
  });

  it("CANDIDATE-U-RETINV-003: legacy delegation command in agent-memory fails asset-drift", () => {
    const r = assetDriftWith(
      join(".claude", "agent-memory", "x", "MEMORY.md"),
      `run ${legacyName} codex now`,
    );
    expect(r.ok).toBe(false);
    expect(r.violations.map((v) => v.kind)).toContain("legacy-command-residue");
  });

  it("CANDIDATE-U-RETINV-004: legacy source path in a prompt template fails asset-drift", () => {
    const r = assetDriftWith(
      join("docs", "templates", "prompts", "p.md"),
      `see ~/${LEGACY_SOURCE_REPO}/x`,
    );
    expect(r.ok).toBe(false);
    expect(r.violations.map((v) => v.kind)).toContain("legacy-source-path-residue");
  });

  it("CANDIDATE-U-RETINV-005: old 9-mode residue in a skill fails asset-drift", () => {
    const r = assetDriftWith(join("docs", "skills", "modes.md"), "use the 9-mode router");
    expect(r.ok).toBe(false);
    expect(r.violations.map((v) => v.kind)).toContain("legacy-runtime-name-residue");
  });

  it("CANDIDATE-U-RETINV-006: tracked launcher under bin/ is detected and rejected fail-close", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-retinv-bin-"));
    try {
      mkdirSync(join(root, "bin"), { recursive: true });
      writeFileSync(join(root, "bin", `${bunName}-launcher`), "#!/bin/sh\necho hi\n");
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
          stdio: "ignore",
        });
      git("init");
      git("add", ".");
      git("commit", "-m", "fixture");
      const inventory = collectFinalRetirementSurfaceInventory(root);
      const hit = inventory.find((s) => s.path.startsWith("bin/"));
      expect(hit?.classification).toBe("reachable_production");
      // fail-close: 到達可能な surface を含む inventory は reachable_bun_surface で reject される。
      let thrown: unknown;
      try {
        verifyFinalRetirementSurfaces(root, inventory);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(BunRetirementError);
      expect((thrown as BunRetirementError).reason).toBe("reachable_bun_surface");
    } finally {
      removeTestTree(root);
    }
  });
});
