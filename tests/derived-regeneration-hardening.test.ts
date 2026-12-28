/**
 * issue #2159 Green: r1 review で挙がった反例の回帰 test (FR-080 / AC-096)。
 * oracle (CANDIDATE-U-DERIVE-001〜029) の assertion は弱めず、実装の穴を足で塞ぐ追加の fence である。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyzeRegenerateCiWiring,
  parseDerivedMarker,
  planRegenerate,
} from "../src/derive/regenerate.ts";
import { makeRegenerateIo } from "../src/derive/regenerate-io.ts";
import {
  baseFiles,
  bashRunScript,
  DIGEST,
  E1,
  fakeRepo,
  makeInput,
  workflowYaml,
} from "./support/derived-regeneration-fixture.ts";

const rulesOf = (registry: (typeof E1)[]) =>
  planRegenerate(makeInput(fakeRepo(baseFiles()), registry)).findings.map((f) => f.rule);
const ciRules = (options: Parameters<typeof workflowYaml>[0]) =>
  analyzeRegenerateCiWiring(
    [{ name: "harness-check.yml", text: workflowYaml(options) }],
    bashRunScript,
  )
    .map((f) => f.rule)
    .sort();

describe("issue #2159 hardening (r1 findings)", () => {
  it("non-canonical paths are rejected as derived-path-invalid", () => {
    for (const output of ["./node_modules/a.md", "./.ut-tdd/a.md", "docs//a.md", "docs/./a.md"])
      expect(rulesOf([{ ...E1, output }])).toContain("derived-path-invalid");
  });

  it("a digest followed by extra characters is an incomplete identity", () => {
    const line = `<!-- ut-tdd:derived v1 | id=x | generator=g@1 | source_digest=sha256:${DIGEST}Z | 編集禁止 -->`;
    expect(parseDerivedMarker(line).kind).toBe("identity-invalid");
  });

  it("an inherited generator name is unknown, not a crash", () => {
    const rules = rulesOf([{ ...E1, generator: "__proto__" }]);
    expect(rules).toContain("derived-generator-unknown");
    expect(rulesOf([{ ...E1, generator: "constructor" }])).toContain("derived-generator-unknown");
  });

  it("comments and echoed text are not regenerate commands", () => {
    for (const step of ['"# ut-tdd regenerate --check"', "echo 'ut-tdd regenerate --check'"])
      expect(ciRules({ step })).toContain("derived-ci-missing");
  });

  it("a write-mode call after a check in one step is detected; continuation lines are joined", () => {
    expect(ciRules({ step: '"ut-tdd regenerate --check && ut-tdd regenerate"' })).toContain(
      "derived-ci-write-mode",
    );
    expect(ciRules({ step: "|\n          ut-tdd regenerate \\\n            --check" })).toEqual([]);
  });

  it("boolean or expression forms of if / continue-on-error are not accepted", () => {
    expect(ciRules({ jobExtra: "if: false" })).toContain("derived-ci-skippable");
    expect(ciRules({ stepExtra: `continue-on-error: \${{ true }}` })).toContain(
      "derived-ci-continue-on-error",
    );
  });

  it("multiple checks still report a partial one", () => {
    const rules = ciRules({
      needs: ["classify", "regen-check", "regen-two"],
      extraJobs: `  regen-check:
    runs-on: ubuntu-latest
    steps:
      - run: ut-tdd regenerate --check
  regen-two:
    runs-on: ubuntu-latest
    steps:
      - run: ut-tdd regenerate --check --only x
`,
    });
    expect(rules).toEqual(
      expect.arrayContaining(["derived-ci-multiple-check", "derived-ci-partial"]),
    );
  });

  it("case variants of forbidden areas and duplicate outputs are rejected (case-insensitive file systems)", () => {
    for (const output of ["Node_Modules/probe.md", ".UT-TDD/probe.md"])
      expect(rulesOf([{ ...E1, output }])).toContain("derived-path-invalid");
    const rules = rulesOf([
      { ...E1, id: "a", output: "docs/a.md" },
      { ...E1, id: "b", output: "docs/A.md" },
    ]);
    expect(rules).toContain("derived-duplicate-output");
  });

  it("trailing comments are not commands and quoted flags are real arguments", () => {
    expect(ciRules({ step: "echo ok # ; ut-tdd regenerate --check" })).toContain(
      "derived-ci-missing",
    );
    expect(ciRules({ step: "ut-tdd regenerate # --check" })).toContain("derived-ci-missing");
    expect(ciRules({ step: 'ut-tdd regenerate --check "--only" x' })).toContain(
      "derived-ci-partial",
    );
    expect(ciRules({ step: 'ut-tdd regenerate "--check"' })).toEqual([]);
  });

  it("an aggregate job with an earlier setup step still propagates the failure", () => {
    const text = workflowYaml({ envPlacement: "job" }).replace(
      "    steps:\n      - run: test",
      "    steps:\n      - run: echo setup\n      - run: test",
    );
    expect(text).toContain("echo setup");
    expect(analyzeRegenerateCiWiring([{ name: "harness-check.yml", text }], bashRunScript)).toEqual(
      [],
    );
  });

  it("only steps that really fail the aggregate job count as propagation", () => {
    for (const extra of ["if: false", "continue-on-error: true"]) {
      const text = workflowYaml({ envPlacement: "job" }).replace(
        "    steps:\n      - run: test",
        `    steps:\n      - run: echo setup\n      - ${extra}\n        run: test`,
      );
      expect(text).toContain(extra);
      const rules = analyzeRegenerateCiWiring(
        [{ name: "harness-check.yml", text }],
        bashRunScript,
      ).map((f) => f.rule);
      expect(rules).toContain("derived-ci-aggregate-passes-on-failure");
    }
  });

  it("escaped quotes do not end a quoted string", () => {
    expect(ciRules({ step: 'echo "escaped \\" ; ut-tdd regenerate --check # "' })).toContain(
      "derived-ci-missing",
    );
    expect(ciRules({ step: "ut-tdd regenerate --check" })).toEqual([]);
  });

  it("writes through a junction or symlink are refused", () => {
    const root = mkdtempSync(join(tmpdir(), "regen-root-"));
    const outside = mkdtempSync(join(tmpdir(), "regen-out-"));
    try {
      mkdirSync(join(root, "docs"));
      symlinkSync(outside, join(root, "docs", "link"), "junction");
      expect(() => makeRegenerateIo(root).writeFile("docs/link/probe.md", "x")).toThrow();
      expect(existsSync(join(outside, "probe.md"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
