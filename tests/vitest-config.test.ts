import { describe, expect, it } from "vitest";
import config, { resolveVitestTestTimeoutMs } from "../vitest.config.ts";

describe("U-TESTHYGIENE-001: vitest execution boundary", () => {
  it("pins test discovery, exclusions, and timeout", () => {
    const test = (
      config as {
        cacheDir?: string;
        test?: {
          include?: string[];
          exclude?: string[];
          testTimeout?: number;
          hookTimeout?: number;
          globalSetup?: string[];
        };
      }
    ).test;
    expect((config as { cacheDir?: string }).cacheDir).toBe(
      process.env.UT_TDD_VITEST_CACHE_DIR ?? "node_modules/.vite",
    );
    expect(test?.include).toEqual(["dev/tests/**/*.test.ts"]);
    expect(test?.exclude).toEqual([
      "node_modules/**",
      "dist/**",
      "coverage/**",
      ".git/**",
      "**/.ut-tdd/**",
    ]);
    expect(test?.testTimeout).toBe(
      resolveVitestTestTimeoutMs({ ci: process.env.CI, platform: process.platform }),
    );
    expect(test?.hookTimeout).toBe(test?.testTimeout);
    expect(resolveVitestTestTimeoutMs({ ci: "true", platform: "win32" })).toBe(90_000);
    expect(resolveVitestTestTimeoutMs({ ci: "true", platform: "linux" })).toBe(30_000);
    expect(resolveVitestTestTimeoutMs({ platform: "win32" })).toBe(30_000);
    expect(resolveVitestTestTimeoutMs({ platform: "linux" })).toBe(30_000);
    expect(test?.globalSetup).toEqual(["dev/tests/global-setup.ts"]);
  });
});
