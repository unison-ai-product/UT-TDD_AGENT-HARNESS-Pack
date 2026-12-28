import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import { analyzeAc082Commit } from "../src/lint/ac082-transition.ts";
import { lrgOk } from "./support/layer-registry-fixture.ts";

const roots: string[] = [];
function fixture(withRegistry = true): { root: string; commit: string } {
  const root = mkdtempSync(join(tmpdir(), "ac082-committed-tree-"));
  roots.push(root);
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Fixture"], { cwd: root });
  const put = (path: string, bytes: string | Buffer) => {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, bytes);
  };
  const { registry, contract } = lrgOk();
  if (withRegistry) put("docs/process/vmodel-layer-registry.yaml", YAML.stringify(registry));
  put("docs/process/vmodel-contract.yaml", YAML.stringify(contract));
  put("product/guide.md", "L8 結合テスト\n"); // v3.1 の語 (検査器への入力)
  put("product/parts/templates/design/L6-function-spec.md", "retained L6 template\n");
  put("product/opaque.bin", Buffer.from([0, 1, 2]));
  put("product/invalid-utf8.txt", Buffer.from([0xc3, 0x28]));
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["commit", "-qm", "fixture"], { cwd: root });
  return {
    root,
    commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  };
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}, 60_000);

describe("AC-082 committed-tree and CLI behavior", () => {
  it("reads committed blobs, skips binary/invalid UTF-8, and reports old vocabulary", () => {
    const { root, commit } = fixture();
    writeFileSync(join(root, "product/guide.md"), "clean working tree content\n");
    const report = analyzeAc082Commit(root, commit);
    expect(report.commit).toBe(commit);
    expect(report.findings).toEqual([{ code: "ac082.legacy_references", actual: 1 }]);
    expect(report.binarySkippedPaths).toEqual(["product/invalid-utf8.txt", "product/opaque.bin"]);
    expect(report.oldVocabulary).toMatchObject({ ok: true });
    const cli = spawnSync(
      process.execPath,
      [join(process.cwd(), "src/cli.ts"), "old-vocabulary", "check", "--commit", commit],
      {
        cwd: root,
        encoding: "utf8",
      },
    );
    expect(cli.status).toBe(1);
    expect(JSON.parse(cli.stdout)).toMatchObject({
      commit,
      findings: [{ code: "ac082.legacy_references", actual: 1 }],
    });
  }, 90_000);

  it("CANDIDATE-U-TPREG-022: excludes the real transitional placement paths from the commit audit", () => {
    const { root } = fixture();
    const path = "docs/design/harness/L10-ux/visual-design.md"; // v3.1 の番号のまま残す経過措置の path (O-08)
    writeFileSync(join(root, "product/guide.md"), `See ${path}\n`);
    execFileSync("git", ["commit", "-qam", "refer to a transitional path"], { cwd: root });
    const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
    const report = analyzeAc082Commit(root, commit.trim());
    expect(report.findings).toEqual([]);
    expect(report.oldVocabulary?.allowed?.transitional_path).toBe(1);
  });

  it("rejects a committed tree with a missing registry", () => {
    const { root, commit } = fixture(false);
    const report = analyzeAc082Commit(root, commit);
    expect(report.oldVocabulary).toMatchObject({ ok: false, code: "vocabulary_invalid" });
    expect(report.findings).toContainEqual({ code: "ac082.vocabulary_invalid" });
  });
});
