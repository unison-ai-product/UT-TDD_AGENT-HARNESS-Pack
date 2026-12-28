// ローカルの既定の Vitest worker 数の上限 (issue #1665)。
// 契約: dev/docs/design/harness/L6-function-design/snapshot-runner-lock.md §16。
// 純関数で、環境変数と CPU 数は引数で受ける。値は vitest.config.ts の test.maxWorkers に入る。

export const LOCAL_VITEST_MAX_WORKERS_CEILING = 4;

export function resolveLocalVitestMaxWorkers(input: {
  env: { CI?: string };
  cpuCount: number;
}): number | undefined {
  if (input.env.CI === "true") return undefined;
  const half =
    Number.isFinite(input.cpuCount) && input.cpuCount > 0 ? Math.floor(input.cpuCount / 2) : 0;
  return Math.max(1, Math.min(LOCAL_VITEST_MAX_WORKERS_CEILING, half));
}
