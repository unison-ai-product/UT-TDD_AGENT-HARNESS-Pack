import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  loadBunDebtAllowlists,
  resolveBunDebtAllowlistPath,
} from "../src/lint/runtime-portability.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

const dir = mkdtempSync(join(tmpdir(), "debt-registry-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const REAL = join(headSnapshotRoot(), "dev", "docs", "governance", "bun-debt-allowlist.json");
const write = (name: string, body: unknown): string => {
  const p = join(dir, name);
  writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body), "utf8");
  return p;
};
const valid = (over: Record<string, unknown> = {}) => ({
  schema_version: "bun-debt-allowlist.v1",
  rules: { spawn: { "a.ts": 1 }, import: {}, global: {}, ...over },
});

describe("bun debt allowlist registry (Issue #2284)", () => {
  it("CANDIDATE-U-RPORT-019: real registry keeps the migrated entries and pins", () => {
    const real = loadBunDebtAllowlists(REAL);
    expect(real.spawn.size).toBe(6);
    expect(real.import.size).toBe(1);
    expect(real.global.size).toBe(3);
    expect(real.spawn.get("src/cli/distribution.ts")).toBe(2);
    expect(real.import.get("dev/tests/runtime-portability.test.ts")).toBe(5);
    expect(real.global.get("src/lint/runtime-portability.ts")).toBe(3);
    expect(JSON.parse(readFileSync(REAL, "utf8")).schema_version).toBe("bun-debt-allowlist.v1");
  });

  it("CANDIDATE-U-RPORT-020: the loaded content comes from the given registry", () => {
    const a = loadBunDebtAllowlists(write("a.json", valid()));
    const b = loadBunDebtAllowlists(write("b.json", valid({ spawn: { "b.ts": 3, "c.ts": 0 } })));
    expect([...a.spawn]).toEqual([["a.ts", 1]]);
    expect([...b.spawn]).toEqual([
      ["b.ts", 3],
      ["c.ts", 0],
    ]);
  });

  it("CANDIDATE-U-RPORT-021: a missing registry throws", () => {
    expect(() => loadBunDebtAllowlists(join(dir, "absent.json"))).toThrow();
  });

  it("CANDIDATE-U-RPORT-022: malformed JSON or unknown schema throws", () => {
    expect(() => loadBunDebtAllowlists(write("bad.json", "{not json"))).toThrow();
    expect(() =>
      loadBunDebtAllowlists(
        write("v2.json", { ...valid(), schema_version: "bun-debt-allowlist.v2" }),
      ),
    ).toThrow(/unsupported schema/);
  });

  it("CANDIDATE-U-RPORT-023: a missing or non-object rule table throws with its name", () => {
    for (const key of ["spawn", "import", "global"]) {
      const rules = { ...valid().rules } as Record<string, unknown>;
      delete rules[key];
      expect(() => loadBunDebtAllowlists(write(`m-${key}.json`, { ...valid(), rules }))).toThrow(
        new RegExp(`rules.${key} missing`),
      );
      expect(() => loadBunDebtAllowlists(write(`n-${key}.json`, valid({ [key]: 3 })))).toThrow(
        new RegExp(`rules.${key} missing`),
      );
    }
  });

  it("CANDIDATE-U-RPORT-024: non-integer, negative or non-numeric pins throw with path and rule", () => {
    for (const [i, pin] of [1.5, -1, "2", null].entries()) {
      expect(() =>
        loadBunDebtAllowlists(write(`p${i}.json`, valid({ import: { "x.ts": pin } }))),
      ).toThrow(/invalid pin for import:x\.ts/);
    }
  });

  it("CANDIDATE-U-RPORT-025: the single bundle starts without the docs tree beside it", () => {
    const outfile = join(dir, "bundle", "ut-tdd.mjs");
    // Build in the inherited execution root (a HEAD snapshot that also has node_modules), as the
    // pack runtime installer fixture does: esbuild's JS API ignores NODE_PATH, and the reference
    // snapshot has no node_modules. The bundle is then started from a dir with no docs tree.
    execFileSync(
      process.execPath,
      [resolve("dev/scripts/build-node.mjs"), outfile, join(dir, "bundle-meta.json")],
      { stdio: "pipe" },
    );
    const out = execFileSync(process.execPath, [outfile, "--help"], { cwd: dir, encoding: "utf8" });
    expect(out).toContain("ut-tdd");
  }, 120000);
});

describe("#2876 bun debt allowlist の dual-root 解決", () => {
  it("CANDIDATE-U-RPORT-DUALROOT-001: 移動前後のどちらの配置でも allowlist を読む", () => {
    for (const segs of [
      ["docs", "governance"],
      ["dev", "docs", "governance"],
    ]) {
      const root = mkdtempSync(join(dir, "layout-"));
      mkdirSync(join(root, "docs", "governance"), { recursive: true });
      mkdirSync(join(root, ...segs), { recursive: true });
      const file = join(root, ...segs, "bun-debt-allowlist.json");
      writeFileSync(file, JSON.stringify(valid()), "utf8");
      expect(resolveBunDebtAllowlistPath(root)).toBe(file);
      expect(loadBunDebtAllowlists(resolveBunDebtAllowlistPath(root)).spawn.get("a.ts")).toBe(1);
    }
  });

  it("CANDIDATE-U-RPORT-DUALROOT-002: 現状の repo (旧配置) では既存の registry を選ぶ", () => {
    expect(resolveBunDebtAllowlistPath(join(REAL, "..", "..", ".."))).toBe(REAL);
  });
});
