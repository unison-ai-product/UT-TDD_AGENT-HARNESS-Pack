/**
 * `ut-tdd memory retire` (memory.md §4.2、issue #963)。既定は dry-run。
 * `--archive` のときだけ、閉じた PR / issue に紐づくエピソードを archive へ移す (削除はしない)。
 */
import { realpathSync } from "node:fs";
import { dirname } from "node:path";
import type { Command } from "commander";
import { requireProjectMemoryRoot } from "../memory/project-memory-root.ts";
import {
  type MemoryArchiveDbPort,
  type RetireMemoryEpisodesFailure,
  type RetireMemoryEpisodesPorts,
  type RetireMemoryEpisodesResult,
  retireMemoryEpisodes,
} from "../memory/service.ts";
import { requireRuntimeRepoRoot } from "../runtime/repo-root.ts";
import { defaultHarnessDbPath } from "../state-db/index.ts";
import { createMemoryArchiveDbPort } from "../state-db/memory-archive-db.ts";

import { createGitHubStatusResolver } from "./memory-github-status.ts";

export interface MemoryRetireDeps {
  /** DB を持つ project root。既定は canonical root で、それ以外を返すと何もせずに失敗する。 */
  dbProjectRoot?: (canonicalProjectRoot: string) => string;
  createDbPort?: (repoRoot: string) => MemoryArchiveDbPort;
  resolveGitHubStatus?: RetireMemoryEpisodesPorts["resolveGitHubStatus"];
}

function sameRoot(left: string, right: string): boolean {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
}

/** 正本のファイルと DB が同じ root にあることを確かめてから、adapter を作って退避を呼ぶ。 */
export function runMemoryRetire(
  input: { cwd: string; nowISO: string; archive: boolean; includeInferred: boolean },
  deps: MemoryRetireDeps = {},
): RetireMemoryEpisodesResult | RetireMemoryEpisodesFailure {
  const { canonicalProjectRoot, projectId } = requireProjectMemoryRoot(input.cwd);
  const dbRoot = (deps.dbProjectRoot ?? ((root) => root))(canonicalProjectRoot);
  if (!sameRoot(dirname(dirname(defaultHarnessDbPath(dbRoot))), canonicalProjectRoot)) {
    return { ok: false, reason: "memory_archive_io_failed" };
  }
  return retireMemoryEpisodes(
    {
      repoRoot: canonicalProjectRoot,
      nowISO: input.nowISO,
      dryRun: !input.archive,
      includeInferred: input.includeInferred,
    },
    {
      db: (deps.createDbPort ?? createMemoryArchiveDbPort)(dbRoot),
      resolveGitHubStatus: deps.resolveGitHubStatus ?? createGitHubStatusResolver(projectId),
    },
  );
}

export function formatMemoryRetireReport(report: RetireMemoryEpisodesResult): string[] {
  return [
    `memory retire (${report.dryRun ? "dry-run" : "archive"}): total=${report.total}`,
    ...Object.entries(report.counts).map(([bucket, count]) => `  ${bucket}: ${count}`),
    `閉じた対象に紐づくもの: ${report.retirable.length}`,
    ...report.retirable.map(
      (row) => `  ${row.lifecycle_source} ${row.source_path} <- ${row.bound_to.join(" ")}`,
    ),
    `${report.dryRun ? "--archive で移すもの" : "archive へ移したもの"}: ${report.moved.length}`,
    ...report.moved.map((row) => `  ${row.source_path} -> ${row.destination_path}`),
  ];
}

export function registerMemoryRetireCommand(memory: Command): void {
  memory
    .command("retire")
    .description("閉じた PR / issue に紐づく memory を archive へ移す。既定は dry-run")
    .option("--archive", "実際に移す (削除はしない)", false)
    .option("--include-inferred", "番号から推定したエピソードも移す対象に含める", false)
    .option("--json", "JSON で出力する", false)
    .action((options: { archive: boolean; includeInferred: boolean; json: boolean }) => {
      try {
        const result = runMemoryRetire({
          cwd: requireRuntimeRepoRoot({ allowCwdFallback: true }),
          nowISO: new Date().toISOString(),
          archive: options.archive,
          includeInferred: options.includeInferred,
        });
        if (!result.ok) {
          process.stderr.write(
            `memory retire: ${result.reason} (manifest・移し先・DB の索引のどれかが一致しない。索引が古いときは ut-tdd db rebuild)\n`,
          );
          process.exitCode = 1;
        }
        if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        else if (result.ok)
          process.stdout.write(`${formatMemoryRetireReport(result).join("\n")}\n`);
      } catch (error) {
        process.stderr.write(
          `memory retire: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        process.exitCode = 1;
      }
    });
}
