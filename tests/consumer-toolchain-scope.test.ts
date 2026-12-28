import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectDoctorCheckRun } from "../src/doctor/runner.ts";
import { nodeDoctorDeps } from "../src/doctor/runtime-state.ts";
import { checkConsumerToolchain } from "../src/doctor/toolchain.ts";
import { removeTestTree } from "./support/temp-tree.ts";

/** 契約: consumer-design-phase-doctor.md §4。導入先に本体の道具の固定を要求しない。 */
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) removeTestTree(root);
});

function consumerRepo(files: Record<string, string> = {}, dirs: readonly string[] = []): string {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-consumer-toolchain-"));
  roots.push(root);
  for (const dir of dirs) mkdirSync(join(root, dir));
  for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
  return root;
}

const noClaude = (): never => {
  throw new Error("claude is not probed in this test");
};

function toolchainPin(
  root: string,
  profile: "consumer-toolchain" | "source-toolchain" = "consumer-toolchain",
) {
  const run = collectDoctorCheckRun(
    { ...nodeDoctorDeps(root), probePathClaude: noClaude },
    { profile },
  );
  const result = run.checks[run.checkIds.indexOf("toolchain-pin")];
  if (!result) throw new Error("toolchain-pin did not run");
  return { ok: result.ok, text: result.messages.join("\n") };
}

const PRODUCT = JSON.stringify({ name: "product", version: "1.0.0" });

describe("consumer-toolchain の対象 (consumer-design-phase-doctor.md §4)", () => {
  it("CANDIDATE-U-CDPD-007: src も package.json も無ければ、理由付きで対象外にする", () => {
    const result = toolchainPin(consumerRepo());
    expect(result.ok).toBe(true);
    expect(result.text).toContain("not-applicable (実装前)");
    expect(result.text).not.toContain("OK");
  });

  it("CANDIDATE-U-CDPD-008: package.json が現れたら、次の実行から検査に戻る", () => {
    const root = consumerRepo();
    expect(toolchainPin(root).text).toContain("not-applicable");
    writeFileSync(join(root, "package.json"), PRODUCT);
    expect(toolchainPin(root).text).not.toContain("not-applicable");
  });

  it("CANDIDATE-U-CDPD-009: src だけでも検査する", () => {
    expect(toolchainPin(consumerRepo({}, ["src"])).text).not.toContain("not-applicable");
  });

  it.each([
    ["Node の製品", { "package.json": PRODUCT }],
    ["Node 以外の製品", { "pyproject.toml": "[project]\nname = 'product'\n" }],
  ])("CANDIDATE-U-CDPD-014: %s に本体の道具の固定を要求しない", (_name, files) => {
    const result = toolchainPin(consumerRepo(files, ["src"]));
    expect(result.ok).toBe(true);
    expect(result.text).toContain(process.versions.node);
  });

  it.each([
    "source",
    "pack",
  ])("CANDIDATE-U-CDPD-014: %s の印がある repo は固定を検査する", (profile) => {
    const marked = JSON.stringify({ utTdd: { artifactProfile: profile } });
    const result = toolchainPin(consumerRepo({ "package.json": marked }));
    expect(result.ok).toBe(false);
    expect(result.text).toContain("node-version-mismatch");
  });

  it("CANDIDATE-U-CDPD-014: 対応範囲の外の Node は赤にする", () => {
    const root = consumerRepo({ "package.json": PRODUCT });
    for (const [version, ok] of [
      ["24.22.2", false],
      ["24.22.3", true],
      ["24.99.0", true],
      ["25.0.0", false],
    ] as const)
      expect(checkConsumerToolchain(root, version).ok, version).toBe(ok);
  });

  it("CANDIDATE-U-CDPD-014: source-toolchain は印が無くても固定を検査する", () => {
    const root = consumerRepo({ "package.json": PRODUCT });
    expect(toolchainPin(root, "source-toolchain").ok).toBe(false);
  });
});
