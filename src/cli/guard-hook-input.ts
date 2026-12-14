import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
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

export function sessionTouchedFilesForGuard(
  repoRoot: string,
  sessionId: string | undefined,
): string[] {
  if (!sessionId) return [];
  const safe = sessionId.replace(/[\\/]+/g, "_");
  const file = join(repoRoot, ".ut-tdd", "logs", "session", `${safe}.jsonl`);
  if (!existsSync(file)) return [];
  const touched: string[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line) as { target?: string };
      if (ev.target) touched.push(...sessionLogTargetCandidates(ev.target, repoRoot));
    } catch {
      // Ignore malformed session-log rows; preflight should keep checking other rows.
    }
  }
  return touched;
}

/**
 * session-log の `target` は `summarize()` (src/runtime/session-log.ts) が書く
 * `${tool_name} ${path}` 形 (path 系ツールのみ、frozen: U-SLOG-007 系)。work-guard が突合する
 * `targetPath` は path 単体なので、生の target をそのまま touched set に入れるだけでは
 * 常に不一致になる (2026-09-24 是正: own-session の apply_patch/write_file が誤って
 * foreign-uncommitted 扱いされていた)。raw 値に加え、先頭の空白区切りトークン (tool_name) を
 * 剥がした残り (= path 候補) も候補に含める。
 */
function sessionLogTargetCandidates(target: string, repoRoot: string): string[] {
  const candidates = [normalizeRepoRelative(target, repoRoot)];
  const spaceIdx = target.indexOf(" ");
  if (spaceIdx > 0) {
    candidates.push(normalizeRepoRelative(target.slice(spaceIdx + 1), repoRoot));
  }
  return candidates;
}
