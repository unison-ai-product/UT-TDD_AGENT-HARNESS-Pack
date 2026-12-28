import type { Command } from "commander";
import { harnessDbStatus } from "../state-db/maintenance.ts";

/** Register the read-only harness database status command. */
export function registerDbStatusCommand(db: Command): void {
  db.command("status")
    .description(
      "harness.db の schema version / table / 行数 / orphan を報告 (read-only、新規作成しない)",
    )
    .option("--json", "JSON output")
    .option("--table-counts", "include per-table row counts for existing user tables (JSON only)")
    .action((opts: { json?: boolean; tableCounts?: boolean }) => {
      if (opts.tableCounts && !opts.json) {
        process.stderr.write("--table-counts requires --json\n");
        process.exitCode = 2;
        return;
      }
      const status = harnessDbStatus(process.cwd(), { tableCounts: opts.tableCounts });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
        return;
      }
      if (!status.initialized) {
        process.stdout.write(
          `db status: not initialized (${status.path})\n  → 'ut-tdd db rebuild' で schema を作成\n`,
        );
        return;
      }
      const stale =
        status.schemaVersion !== status.expectedVersion
          ? ` (expected ${status.expectedVersion})`
          : "";
      process.stdout.write(
        `db status: schema v${status.schemaVersion}${stale}, tables ${status.tableCount}, rows ${status.totalRows}, orphan trace_edges ${status.orphanTraceEdges}\n`,
      );
      if (status.missingTables.length > 0) {
        process.stdout.write(`  ⚠ missing tables: ${status.missingTables.join(", ")}\n`);
      }
    });
}
