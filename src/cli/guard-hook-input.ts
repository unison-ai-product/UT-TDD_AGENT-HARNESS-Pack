import { extractEditTargets, normalizeRepoRelative } from "../runtime/work-guard.ts";

export function parseHookInput<T>(raw: string): T | null {
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, "") || "{}") as T;
  } catch {
    return null;
  }
}

export function hookTargetPaths(
  input: { tool_input?: unknown } | null,
  repoRoot: string,
): string[] {
  return extractEditTargets(input?.tool_input).map((target) =>
    normalizeRepoRelative(target, repoRoot),
  );
}
