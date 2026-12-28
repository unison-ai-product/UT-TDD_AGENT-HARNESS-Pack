import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { evaluateRightArmStaticGate } from "../src/gate/right-arm-static.ts";
import { evaluateStaticGate } from "../src/gate/static.ts";
import { finalV2, v1 } from "./support/layer-gate-transition-fixtures.ts";

const FIXTURE_ROOT = join(process.cwd(), "dev/tests/fixtures/layer-gate-transition-consumer");
const G11_MANIFEST = ".ut-tdd/evidence/g11-uat/engine-swap.json";
const G11_DOC = "docs/process/evidence/g11-uat-review-design.md";
const G11_TRACE = ".ut-tdd/evidence/g11-uat/artifacts/trace-review.json";
const G11_DECISION = ".ut-tdd/evidence/g11-uat/artifacts/po-uat-decision.json";

function root(): string {
  const path = mkdtempSync(join(tmpdir(), "ut-tdd-v2-consumer-gates-"));
  cpSync(FIXTURE_ROOT, path, { recursive: true });
  cpSync(join(path, "runtime-evidence"), join(path, ".ut-tdd"), { recursive: true });
  writeFileSync(
    join(path, "package.json"),
    JSON.stringify({ utTdd: { artifactProfile: "consumer" } }),
  );
  return path;
}

function writeContract(repoRoot: string, value: unknown): void {
  const path = join(repoRoot, "docs/process/vmodel-contract.yaml");
  writeFileSync(path, YAML.stringify(value));
}

function runG12(mutate: (root: string) => void): { passed: boolean; messages: string[] } {
  return runGate("G12", mutate);
}

function runGate(
  gate: string,
  mutate: (root: string) => void,
): { passed: boolean; messages: string[] } {
  const repoRoot = root();
  try {
    writeContract(repoRoot, finalV2());
    mutate(repoRoot);
    return evaluateStaticGate({ gate, repoRoot });
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
}

describe("final v2 gates on an old-placement consumer", () => {
  it("passes G8-G13 with consumer docs and retained G11 evidence", () => {
    const repoRoot = root();
    try {
      writeContract(repoRoot, finalV2());
      for (const gate of ["G8", "G9", "G10", "G11", "G12", "G13"]) {
        const result = evaluateStaticGate({ gate, repoRoot });
        expect(result.passed, `${gate}: ${result.messages.join("; ")}`).toBe(true);
      }
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it("keeps the old G11 validator passing on the same fixture under v1", () => {
    const repoRoot = root();
    try {
      writeContract(repoRoot, v1());
      const result = evaluateRightArmStaticGate("G11", repoRoot);
      expect(result.passed, result.messages.join("; ")).toBe(true);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it.each([
    [
      "schema marker",
      (root: string) =>
        updateManifest(root, (value) => (value.schema_version = "g12-acceptance-evidence-v1")),
    ],
    [
      "output digest",
      (root: string) =>
        updateManifest(root, (value) => (command(value).output_digest = "sha256:bad")),
    ],
    [
      "unknown mandatory UAT",
      (root: string) =>
        updateManifest(root, (value) => (value.mandatory_uat_ids as string[]).push("UAT-MISSING")),
    ],
    ["empty plan", (root: string) => updateManifest(root, (value) => (value.plan_id = ""))],
    [
      "failed command",
      (root: string) => updateManifest(root, (value) => (command(value).exit_code = 1)),
    ],
    ["missing commands", (root: string) => updateManifest(root, (value) => (value.commands = []))],
    [
      "rejected PO decision",
      (root: string) => updateJson(root, G11_DECISION, (value) => (value.decision = "reject")),
    ],
    [
      "untraced requirement",
      (root: string) => updateJson(root, G11_TRACE, (value) => (value.requirements = [])),
    ],
    [
      "one omitted trace requirement",
      (root: string) =>
        updateJson(root, G11_TRACE, (value) => {
          if (Array.isArray(value.requirements)) value.requirements.pop();
        }),
    ],
    ["duplicate UAT case", (root: string) => duplicateUatCase(root)],
  ])("rejects G12 when retained G11 has %s", (_name, mutate) => {
    expect(runG12(mutate).passed).toBe(false);
    const repoRoot = root();
    try {
      writeContract(repoRoot, v1());
      mutate(repoRoot);
      expect(evaluateRightArmStaticGate("G11", repoRoot).passed).toBe(false);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it("requires the exact legacy G11 engine-swap manifest", () => {
    const result = runG12((repoRoot) => {
      const path = join(repoRoot, G11_MANIFEST);
      const misplaced = path.replace("engine-swap.json", "ok.json");
      writeFileSync(misplaced, readFileSync(path, "utf8"));
      rmSync(path);
    });
    expect(result.passed).toBe(false);
  });

  it("checks every legacy G11 manifest and matches the old v1 exit-code rejection", () => {
    const finalResult = runG12(failLegacyOkManifest);
    expect(finalResult.passed).toBe(false);
    expect(finalResult.messages.join("\n")).toContain(
      ".ut-tdd/evidence/g11-uat/ok.json: command cmd-consumer-uat exit_code is non-zero",
    );

    const repoRoot = root();
    try {
      writeContract(repoRoot, v1());
      failLegacyOkManifest(repoRoot);
      const oldResult = evaluateRightArmStaticGate("G11", repoRoot);
      expect(oldResult.passed).toBe(false);
      expect(oldResult.messages.join("\n")).toContain(
        ".ut-tdd/evidence/g11-uat/ok.json: command cmd-consumer-uat exit_code is non-zero",
      );
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it.each([
    ["G8", "docs/process/l8-discrepancy-register.yaml"],
    ["G9", "docs/test-design/L8-integration-test-design.md"], // v3.1 の番号の導入先の path
    ["G10", "docs/test-design/L9-system-test-design.md"], // v3.1 の番号の導入先の path
    ["G11", "docs/test-design/L10-ux-validation-test-design.md"], // v3.1 の番号の導入先の path
    ["G12", "docs/test-design/L12-acceptance-test-design.md"],
    ["G13", "docs/process/evidence/g13-post-deploy-verification-design.md"],
  ])("rejects consumer %s when its required target is absent", (gate, path) => {
    const repoRoot = root();
    try {
      writeContract(repoRoot, finalV2());
      rmSync(join(repoRoot, path));
      const result = evaluateStaticGate({ gate, repoRoot });
      expect(result.passed, `${gate}: ${result.messages.join("; ")}`).toBe(false);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it.each([
    ["G9", ".ut-tdd/evidence/g8-integration/ok.json", "G9"],
    ["G10", ".ut-tdd/evidence/g9-system/ok.json", "G10"],
    ["G11", ".ut-tdd/evidence/g10-ux/ok.json", "G11"],
  ])("rejects %s evidence when its manifest gate is rewritten to the runtime gate", (gate, path, badGate) => {
    const result = runGate(gate, (repoRoot) =>
      updateJson(repoRoot, path, (value) => (value.gate = badGate)),
    );
    expect(result.passed).toBe(false);
  });

  it("allows an unknown non-empty consumer evidence profile", () => {
    const repoRoot = root();
    try {
      writeContract(repoRoot, finalV2());
      writeFileSync(
        join(repoRoot, "package.json"),
        JSON.stringify({ utTdd: { artifactProfile: "custom-consumer-profile" } }),
      );
      const result = evaluateStaticGate({ gate: "G12", repoRoot });
      expect(result.passed, result.messages.join("; ")).toBe(true);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it("rejects G12 when its acceptance result file is absent", () => {
    const result = runG12((repoRoot) => {
      rmSync(join(repoRoot, "tests/fixtures/g12-consumer/acceptance-results.txt"));
    });
    expect(result.passed).toBe(false);
  });
});

function updateManifest(root: string, mutate: (value: Record<string, unknown>) => void): void {
  updateJson(root, G11_MANIFEST, mutate);
}

function updateJson(
  root: string,
  path: string,
  mutate: (value: Record<string, unknown>) => void,
): void {
  const absolutePath = join(root, path);
  const value = JSON.parse(readFileSync(absolutePath, "utf8")) as Record<string, unknown>;
  mutate(value);
  writeFileSync(absolutePath, JSON.stringify(value));
}

function command(value: Record<string, unknown>): Record<string, unknown> {
  const commands = value.commands;
  if (!Array.isArray(commands) || typeof commands[0] !== "object" || commands[0] === null)
    throw new Error("G11 fixture command missing");
  return commands[0] as Record<string, unknown>;
}

function duplicateUatCase(root: string): void {
  const path = join(root, G11_DOC);
  const content = readFileSync(path, "utf8");
  const row = content.match(/^\|.*UAT-CONSUMER-01.*\|$/m)?.[0];
  if (!row) throw new Error("G11 fixture case row missing");
  writeFileSync(path, content.replace(row, `${row}\n${row}`));
}

function failLegacyOkManifest(root: string): void {
  updateJson(root, ".ut-tdd/evidence/g11-uat/ok.json", (value) => {
    const commands = value.commands;
    if (!Array.isArray(commands) || typeof commands[0] !== "object" || commands[0] === null)
      throw new Error("G11 fixture command missing");
    (commands[0] as Record<string, unknown>).exit_code = 1;
  });
}
