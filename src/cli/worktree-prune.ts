/**
 * `ut-tdd worktree prune` (issue #384 / #2470、L6 worktree-lifecycle §5)。
 * 既定は dry-run。`--apply` のときだけ回収 (trash への rename) と自動 purge を行う。
 */
import { basename, dirname } from "node:path";
import type { Command } from "commander";
import {
  commonDirOfRepository,
  type PruneReport,
  runPrune,
} from "../runtime/worktree-retention/application/index.ts";

export function formatPruneReport(report: PruneReport, apply: boolean): string[] {
  const lines = [`worktree prune (${apply ? "apply" : "dry-run"})`];
  if (report.blocked) lines.push(`blocked: ${report.blocked}`);
  lines.push(`回収できる: ${report.reapable.length}`);
  for (const p of report.reapable) lines.push(`  reap ${p}`);
  lines.push(`保持中: ${report.retained.length}`);
  lines.push(`回収できない: ${report.denied.length}`);
  for (const d of report.denied) lines.push(`  ${d.path} (${d.reason})`);
  lines.push(`自動 purge の対象: ${report.purgeDue.length}`);
  lines.push(`purge 要確認: ${report.purgeNeedsConfirmation.length}`);
  for (const c of report.purgeNeedsConfirmation) {
    lines.push(
      `  ${c.id} ${c.originalPath} moved_at=${c.movedAt} 失われるもの: dirty_file_count=${c.dirtyFileCount} unmerged_commit_count=${c.unmergedCommitCount}`,
    );
  }
  for (const a of report.applied) lines.push(`  ${a.kind} ${a.target}: ${a.result}`);
  lines.push(`deferred: reap=${report.deferred.reap} purge=${report.deferred.purge}`);
  return lines;
}

export function registerWorktreeCommands(program: Command): void {
  const worktree = program.command("worktree").description("worktree と branch の保持・回収");
  worktree
    .command("prune")
    .description("回収 (trash) と自動 purge。既定は dry-run")
    .option("--apply", "回収と自動 purge を実行する", false)
    .option("--json", "JSON で出力する", false)
    .option("--root <dir>", "回収対象の親 directory", "C:/dev")
    .action(async (options: { apply: boolean; json: boolean; root: string }) => {
      const commonDir = commonDirOfRepository(process.cwd());
      const primary = basename(commonDir) === ".git" ? dirname(commonDir) : process.cwd();
      const report = await runPrune({
        repositoryRoot: primary,
        canonicalRoot: options.root,
        apply: options.apply,
        now: new Date().toISOString(),
        callerCwd: process.cwd(),
      });
      process.stdout.write(
        `${(options.json ? [JSON.stringify(report, null, 2)] : formatPruneReport(report, options.apply)).join("\n")}\n`,
      );
      if (report.blocked || report.applied.some((a) => a.result.startsWith("error"))) {
        process.exitCode = 1;
      }
    });
}
