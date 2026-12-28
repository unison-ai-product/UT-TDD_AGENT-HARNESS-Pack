import { describe, expect, it } from "vitest";
import {
  analyzeLintWiring,
  DEFERRED_LINTS,
  extractImportSpecs,
  type LintWiringInput,
  lintWiringMessages,
  loadLintWiringInput,
} from "../src/lint/lint-wiring.ts";

function input(lintModules: string[], reachableModules: string[]): LintWiringInput {
  return {
    lintModules,
    reachable: new Set(reachableModules.map((m) => `src/lint/${m}.ts`)),
  };
}

describe("analyzeLintWiring (pure)", () => {
  it("all lint modules reachable from a runtime path = ok, none dead", () => {
    const r = analyzeLintWiring(input(["alpha", "beta"], ["alpha", "beta"]));
    expect(r.ok).toBe(true);
    expect(r.wired).toEqual(["alpha", "beta"]);
    expect(r.unwired).toEqual([]);
    expect(r.deferred).toEqual([]);
  });

  it("an unreachable non-deferred module = dead rule = violation", () => {
    const r = analyzeLintWiring(input(["alpha", "ghost"], ["alpha"]));
    expect(r.ok).toBe(false);
    expect(r.unwired).toEqual(["ghost"]);
    expect(lintWiringMessages(r)[0]).toContain("未配線");
    expect(lintWiringMessages(r)[0]).toContain("ghost");
  });

  it("an unreachable module that is DEFERRED-listed = tolerated (ok)", () => {
    // Deferred pure policies are classified separately from unreachable dead rules.
    const r = analyzeLintWiring(input(["alpha", "record-placement"], ["alpha"]));
    expect(r.ok).toBe(true);
    expect(r.deferred).toEqual(["record-placement"]);
    expect(r.unwired).toEqual([]);
    expect(lintWiringMessages(r)[0]).toContain("record-placement");
  });

  it("a DEFERRED module that is actually reachable = stale declaration = violation", () => {
    const r = analyzeLintWiring(input(["record-placement"], ["record-placement"]));
    expect(r.ok).toBe(false);
    expect(r.staleDeferred).toEqual(["record-placement"]);
    expect(lintWiringMessages(r)[0]).toContain("stale-deferred");
  });

  it("DEFERRED_LINTS entries each carry a non-empty reason", () => {
    for (const [name, reason] of Object.entries(DEFERRED_LINTS)) {
      expect(name.length).toBeGreaterThan(0);
      expect(reason.trim().length).toBeGreaterThan(0);
    }
  });
});

describe("extractImportSpecs (comment-stripping robustness)", () => {
  it("ignores commented-out imports so a dead module is not falsely counted as wired", () => {
    const content = [
      'import { real } from "../lint/alpha";',
      '// import { fake } from "../lint/line-commented";',
      '/* import { blk } from "../lint/block-commented"; */',
    ].join("\n");
    const specs = extractImportSpecs(content);
    expect(specs).toContain("../lint/alpha");
    expect(specs).not.toContain("../lint/line-commented");
    expect(specs).not.toContain("../lint/block-commented");
  });

  it("captures sibling ./ imports + dynamic import()/require() (real reachability edges)", () => {
    const content = [
      'import { x } from "./fr-registry-audit";',
      'const y = await import("./improvement-backlog");',
      'const z = require("./doc-consistency");',
    ].join("\n");
    expect(extractImportSpecs(content)).toEqual(
      expect.arrayContaining(["./fr-registry-audit", "./improvement-backlog", "./doc-consistency"]),
    );
  });
});

describe("loadLintWiringInput (live repo regression fence)", () => {
  it("every src/lint module is reachable or DEFERRED, and the 4 re-wired audits are reachable", () => {
    const r = analyzeLintWiring(loadLintWiringInput());
    // No dead rules; only explicitly justified pure policies are deferred.
    expect(r.unwired).toEqual([]);
    expect(r.staleDeferred).toEqual([]);
    expect(r.deferred).toEqual([
      "backfill-pairing",
      "forward-compat-issue-refs",
      "forward-compat-operator-id",
      "forward-compat-product-manifest",
      "forward-compat-record-provenance",
      "forward-compat-storage-imports",
      "forward-convergence",
      // #2476 の純関数 lint と I/O adapter。doctor への配線は後続 issue で行い、そのとき撤去する。
      "record-placement",
      "record-placement-inputs",
      // #1741 Red の stub だけの保留登録 (#1282 の consumer-trace と同じ扱い)。Green で配線して撤去する。
      "zero-trust-download",
      "zero-trust-download-inputs",
    ]);
    expect(r.ok).toBe(true);
    // The audits this PLAN re-wired into doctor are now genuinely reachable.
    for (const m of [
      "doc-consistency",
      "entity-coverage",
      "fr-registry-audit",
      "improvement-backlog",
      "lint-wiring",
      "proposal-document-coverage",
    ]) {
      expect(r.wired).toContain(m);
    }
  });
});
