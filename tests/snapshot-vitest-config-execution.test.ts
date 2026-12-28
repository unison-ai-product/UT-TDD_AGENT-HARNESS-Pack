import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildSnapshotVitestArgs,
  parseSnapshotRunnerArgs,
} from "../scripts/run-vitest-snapshot.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) removeTestTree(root);
});
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), "snapshot-config-path-"));
  roots.push(root);
  return root;
};

describe("snapshot runner Vitest config execution arguments", () => {
  it("CANDIDATE-U-SNAPARG-006: passes one explicit config path before preserving user arguments", () => {
    const root = fixture();
    writeFileSync(join(root, "vitest.config.ts"), "export default {};");
    expect(buildSnapshotVitestArgs(root, ["tests/a.test.ts", "--reporter=dot"])).toEqual([
      join("node_modules", "vitest", "vitest.mjs"),
      "run",
      "--config",
      join(root, "vitest.config.ts"),
      "tests/a.test.ts",
      "--reporter=dot",
    ]);
  });

  it("CANDIDATE-U-SNAPARG-006: resolves a relative snapshot root to an absolute config path", () => {
    const absoluteRoot = mkdtempSync(join(process.cwd(), ".snapshot-config-relative-"));
    roots.push(absoluteRoot);
    writeFileSync(join(absoluteRoot, "vitest.config.ts"), "export default {};\n");
    const relativeRoot = relative(process.cwd(), absoluteRoot);
    expect(buildSnapshotVitestArgs(relativeRoot, [])[3]).toBe(
      resolve(absoluteRoot, "vitest.config.ts"),
    );
  });

  it("CANDIDATE-U-SNAPARG-006: resolves new-only, identical coexistence, and conflicts", () => {
    const newOnly = fixture();
    mkdirSync(join(newOnly, "dev"));
    writeFileSync(join(newOnly, "dev", "vitest.config.ts"), "export default {};\n");
    expect(buildSnapshotVitestArgs(newOnly, [])[3]).toBe(join(newOnly, "dev", "vitest.config.ts"));

    const identical = fixture();
    mkdirSync(join(identical, "dev"));
    writeFileSync(join(identical, "vitest.config.ts"), "export default {};\n");
    writeFileSync(join(identical, "dev", "vitest.config.ts"), "export default {};\n");
    expect(buildSnapshotVitestArgs(identical, [])[3]).toBe(join(identical, "vitest.config.ts"));

    const conflicting = fixture();
    mkdirSync(join(conflicting, "dev"));
    writeFileSync(join(conflicting, "vitest.config.ts"), "export default {};\n");
    writeFileSync(join(conflicting, "dev", "vitest.config.ts"), "export default { test: {} };\n");
    expect(() => buildSnapshotVitestArgs(conflicting, [])).toThrow("configs conflict");
  });

  it("CANDIDATE-U-SNAPARG-006: rejects missing config before producing a Vitest invocation", () => {
    expect(() => buildSnapshotVitestArgs(fixture(), [])).toThrow("config is missing");
  });

  it("CANDIDATE-U-SNAPARG-007: rejects explicit config overrides only before the separator", () => {
    for (const args of [
      ["--config", "other.ts"],
      ["--config=other.ts"],
      ["-c", "other.ts"],
      ["-c=other.ts"],
      ["--config=a.ts", "--config=b.ts"],
      ["--", "--config", "other.ts"],
      ["--", "-c=other.ts"],
      ["--", "--no-config"],
      ["--", "--reporter", "--no-config"],
    ]) {
      expect(parseSnapshotRunnerArgs(args).kind).toBe(args[0] === "--" ? "run" : "unknown-option");
    }
  });

  it("CANDIDATE-U-SNAPARG-008: checks config-changing values in value positions without rejecting bare values", () => {
    for (const args of [
      ["-t", "--config=other.ts"],
      ["-t", "--config", "other.ts"],
      ["-t", "-c=other.ts"],
      ["-t", "-c", "other.ts"],
      ["--reporter", "--no-config"],
      ["--reporter", "-no-config"],
      ["-t", "--no-config"],
      ["-t", "-no-config"],
    ]) {
      expect(parseSnapshotRunnerArgs(args).kind).toBe("unknown-option");
    }
    for (const args of [
      ["-t", "-c"],
      ["-t", "-c", "--reporter=dot"],
      ["-t=-c"],
      ["-t", "--no-c"],
    ]) {
      expect(parseSnapshotRunnerArgs(args).kind).toBe("run");
    }
  });
});
