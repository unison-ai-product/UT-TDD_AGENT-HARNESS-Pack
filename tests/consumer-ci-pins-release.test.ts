import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as pinsModule from "../src/setup/consumer-ci-pins.ts";
import { CONSUMER_CI_WORKFLOW } from "../src/setup/consumer-ci-workflow.ts";
import { mockDeps } from "./support/setup-test-helpers.ts";

const workflowPath = join(".github", "workflows", "harness-check.yml");
const absolutePath = join("/repo", workflowPath);
const pins = { version: "v0.2.0-canary.16", digest: `sha256:${"9".repeat(64)}` };

function update(existing: string | null): { written: string[]; text: string | undefined } {
  const deps = mockDeps();
  if (existing !== null) deps.files.set(absolutePath, existing);
  const run = Reflect.get(pinsModule, "updateConsumerCiPins") as
    | ((target: typeof deps, value: typeof pins) => string[])
    | undefined;
  expect(typeof run).toBe("function");
  const written = run?.(deps, pins) ?? [];
  return { written, text: deps.files.get(absolutePath) };
}

describe("B02: generated CI installs the Release that setup installed", () => {
  it("replaces only the version and digest values", () => {
    const existing = `# 利用者の注記\n${CONSUMER_CI_WORKFLOW}      # 利用者の step\n`;
    const { written, text } = update(existing);
    expect(written).toEqual([workflowPath]);
    expect(text).toContain(`  UT_TDD_CONSUMER_RUNTIME_VERSION: ${pins.version}\n`);
    expect(text).toContain(`  UT_TDD_CONSUMER_RUNTIME_DIGEST: ${pins.digest}\n`);
    const withoutPins = (source: string | undefined) =>
      source?.split("\n").filter((line) => !/^ {2}UT_TDD_CONSUMER_RUNTIME_/.test(line));
    expect(withoutPins(text)).toEqual(withoutPins(existing));
  });

  it("writes nothing when CI already installs that Release", () => {
    const { text } = update(CONSUMER_CI_WORKFLOW);
    expect(update(text ?? "").written).toEqual([]);
  });

  it("does not move a newer CI pin back, and leaves a missing or unpinned workflow alone", () => {
    const newer = CONSUMER_CI_WORKFLOW.replace("v0.2.0-canary.7", "v0.2.0-canary.17");
    expect(update(newer)).toEqual({ written: [], text: newer });
    expect(update("name: own-ci\n")).toEqual({ written: [], text: "name: own-ci\n" });
    expect(update(null)).toEqual({ written: [], text: undefined });
  });
});
