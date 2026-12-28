import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TestProject } from "vitest/node";
import { shouldPrebuildSharedFixtures } from "./support/shared-fixture-selection.ts";

function project(paths: readonly string[]): Pick<TestProject, "vitest"> {
  return {
    vitest: {
      state: { pathsSet: new Set(paths) },
    },
  } as Pick<TestProject, "vitest">;
}

describe("global setup shared fixture project selection", () => {
  it("uses selected TestProject pathsSet entries", () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "ut-shared-fixture-selection-"));
    try {
      const consumerPath = join(fixtureRoot, "consumer.test.ts");
      const nonConsumerPath = join(fixtureRoot, "plain.test.ts");
      writeFileSync(
        consumerPath,
        ["import { createCleanPack }", 'from "./pack-', 'consumer-runtime.ts";'].join(""),
      );
      writeFileSync(nonConsumerPath, "export const plainTest = true;");

      expect(shouldPrebuildSharedFixtures(project([nonConsumerPath]), {})).toBe(false);
      expect(shouldPrebuildSharedFixtures(project([consumerPath]), {})).toBe(true);
      expect(shouldPrebuildSharedFixtures(project([nonConsumerPath, consumerPath]), {})).toBe(true);
      expect(shouldPrebuildSharedFixtures(project([]), {})).toBe(false);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it("does not use Vitest glob specifications in place of selected paths", () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "ut-shared-fixture-glob-selection-"));
    try {
      const consumerPath = join(fixtureRoot, "consumer.test.ts");
      writeFileSync(consumerPath, ["pack-", "consumer-runtime"].join(""));
      const projectWithGlobOnly = {
        vitest: {
          state: { pathsSet: new Set<string>() },
          globTestSpecifications: [consumerPath],
        },
      } as unknown as Pick<TestProject, "vitest">;
      expect(shouldPrebuildSharedFixtures(projectWithGlobOnly, {})).toBe(false);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it("honors an explicit prebuild disable", () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "ut-shared-fixture-disable-selection-"));
    try {
      const consumerPath = join(fixtureRoot, "consumer.test.ts");
      writeFileSync(consumerPath, ["pack-", "consumer-runtime"].join(""));
      expect(
        shouldPrebuildSharedFixtures(project([consumerPath]), {
          UT_TDD_SHARED_FIXTURE_PREBUILD: "0",
        }),
      ).toBe(false);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });
});
