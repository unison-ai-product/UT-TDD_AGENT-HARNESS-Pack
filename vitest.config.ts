import { defineConfig } from "vitest/config";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { resolveLocalVitestMaxWorkers } from "./src/runtime/vitest-worker-cap.ts";

const assertionRequiredRunner = fileURLToPath(
  new URL("./tests/support/vitest-assertion-required-runner.mjs", import.meta.url),
);
const assertionRequiredExport = fileURLToPath(
  new URL("./tests/support/vitest-assertion-required-export.mjs", import.meta.url),
);

// testTimeout は既定 30 秒。GitHub Actions の Windows runner (CI=true かつ win32) だけ 90 秒にする。
// Windows runner の速度のばらつきによる偽の timeout を避けるためで、local と Linux CI は 30 秒のまま。
// hookTimeout も同じ値にする (Vitest の既定の 10 秒では、fixture を組む beforeAll が Windows CI で時間切れになる)。
export function resolveVitestTestTimeoutMs(input: { ci?: string; platform: string }): number {
  return input.ci === "true" && input.platform === "win32" ? 90_000 : 30_000;
}

// ローカルの既定の worker 数の上限 (issue #1665、dev/docs/design/harness/L6-function-design/vitest-worker-cap.md)。
// CI=true では undefined (Vitest の既定のまま)。明示の --maxWorkers は Vitest の仕様で config より優先する。
const localMaxWorkers = resolveLocalVitestMaxWorkers({
  env: process.env,
  cpuCount: availableParallelism(),
});

export default defineConfig({
  resolve: {
    alias: [{ find: /^vitest$/, replacement: assertionRequiredExport }],
  },
  cacheDir: process.env.UT_TDD_VITEST_CACHE_DIR ?? "node_modules/.vite",
  test: {
    runner: assertionRequiredRunner,
    include: ["tests/**/*.test.ts"],
    exclude: ["node_modules/**", "dist/**", "coverage/**", ".git/**", "**/.ut-tdd/**"],
    testTimeout: resolveVitestTestTimeoutMs({ ci: process.env.CI, platform: process.platform }),
    hookTimeout: resolveVitestTestTimeoutMs({ ci: process.env.CI, platform: process.platform }),
    ...(localMaxWorkers === undefined ? {} : { maxWorkers: localMaxWorkers }),
    setupFiles: ["tests/windows-hide-setup.ts", "tests/claude-probe-fence-setup.ts"],
    globalSetup: ["tests/global-setup.ts"],
    coverage: {
      reporter: ["text", "html", "clover", "json-summary"],
    },
  },
});
