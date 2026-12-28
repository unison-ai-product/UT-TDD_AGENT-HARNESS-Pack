import type { SetupDeps } from "../../src/setup/index.ts";

/** Deterministic in-memory setup dependencies with recorded gh calls. */
export function mockDeps(
  over: Partial<SetupDeps> = {},
): SetupDeps & { files: Map<string, string>; ghCalls: string[][] } {
  const files = new Map<string, string>();
  const ghCalls: string[][] = [];
  return {
    files,
    ghCalls,
    repoRoot: "/repo",
    now: () => "2026-06-02T00:00:00.000Z",
    gh: (args) => {
      ghCalls.push(args);
      return { ok: false, stdout: "" };
    },
    readText: (path) => files.get(path) ?? null,
    writeText: (path, content) => files.set(path, content),
    confirm: () => false,
    isInteractive: false,
    templates: {},
    ...over,
  };
}
