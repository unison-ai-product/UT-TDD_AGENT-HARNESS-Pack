import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { createSetupRefreshHarness } from "./support/consumer-setup-refresh-harness.ts";
import { describe, heavyAfterAll, heavyBeforeAll } from "./support/hook-bounds.ts";

function ciPins(root: string): unknown {
  const text = readFileSync(join(root, ".github", "workflows", "harness-check.yml"), "utf8");
  return (parseYaml(text) as { env?: unknown }).env;
}

describe("B02: setup writes the installed Release into the generated CI", () => {
  let harness: Awaited<ReturnType<typeof createSetupRefreshHarness>>;
  heavyBeforeAll("pack", async () => {
    harness = await createSetupRefreshHarness();
  });
  heavyAfterAll("teardown", () => harness?.remove());

  it("pins the Release on the first install and moves the pin on update", async () => {
    await harness.run({
      beforeUpdate: ({ consumerRoot }) => {
        expect(ciPins(consumerRoot)).toEqual({
          UT_TDD_CONSUMER_RUNTIME_VERSION: harness.fixture.tag,
          UT_TDD_CONSUMER_RUNTIME_DIGEST: harness.fixture.anchor,
        });
      },
      afterUpdate: ({ consumerRoot, nextFixture }) => {
        expect(ciPins(consumerRoot)).toEqual({
          UT_TDD_CONSUMER_RUNTIME_VERSION: nextFixture.tag,
          UT_TDD_CONSUMER_RUNTIME_DIGEST: nextFixture.anchor,
        });
      },
    });
  });
});
