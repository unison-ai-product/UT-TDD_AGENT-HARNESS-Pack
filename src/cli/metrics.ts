import type { Command } from "commander";
import { computeMigrationMetrics } from "../github/migration-metrics.ts";
import { collectSnapshot, type MetricsPort } from "../github/migration-metrics-collect.ts";
import { createGhMetricsPort } from "../github/migration-metrics-port.ts";
import type { BaselineRef, MetricsReport, Stats } from "../github/migration-metrics-types.ts";
import { METRIC_KEYS, MetricsError } from "../github/migration-metrics-types.ts";

/** 2026-10-09 に手で測った基準値 (直近 40 PR の中央値)。式が違うので参考値 (L6 §6)。 */
export const MANUAL_BASELINE: BaselineRef = {
  ci_runs: 2,
  failed_runs: 0,
  flag_receipts: 0.5,
  pr_open_to_merge_h: 1.09,
  issue_to_merge_h: 48.0,
};

const SHA = /^[0-9a-f]{7,40}$/i;

/** 日付だけの入力は since を 00:00Z、until を 23:59:59.999Z に広げる。SHA は commit 日時へ解く。 */
export async function resolveBoundary(
  port: MetricsPort,
  value: string | undefined,
  end: boolean,
): Promise<string | undefined> {
  if (value === undefined) return undefined;
  if (SHA.test(value) && Number.isNaN(Date.parse(value))) return port.commitDate(value);
  if (/^\d{4}-\d\d-\d\d$/.test(value)) return `${value}T${end ? "23:59:59.999" : "00:00:00.000"}Z`;
  return value;
}

function fmt(v: number | null): string {
  return v === null ? "-" : String(v);
}

function statsLine(label: string, s: Stats, base?: number): string {
  const diff =
    base !== undefined && s.median !== null
      ? ` (基準 ${base}, 差 ${Math.round((s.median - base) * 100) / 100})`
      : "";
  return `  ${label}: n=${s.n} 中央値=${fmt(s.median)} p75=${fmt(s.p75)} p90=${fmt(s.p90)} 最大=${fmt(s.max)} 総和=${fmt(s.sum)}${diff}`;
}

/** 人が読む表 (日本語)。--baseline の差は式の違いを含む参考値。 */
export function renderTable(report: MetricsReport, baseline?: BaselineRef): string {
  const lines = [
    `v4 移行の進み具合 (${report.window.since} .. ${report.window.until}、merged PR ${report.window.prCount} 本)`,
    "",
    "[撤去数]",
    `  追加: design_topic=${report.removal.added.design_topic} doctor_check=${report.removal.added.doctor_check} cli_command=${report.removal.added.cli_command}`,
    `  撤去: design_topic=${report.removal.removed.design_topic} doctor_check=${report.removal.removed.doctor_check} cli_command=${report.removal.removed.cli_command}`,
    `  移設 (純減に含めない): ${report.removal.moved}`,
    `  凍結条件 (撤去 >= 追加): ${report.removal.meets_freeze_condition ? "満たす" : "満たさない"}`,
  ];
  if (report.removal.extract_empty.length > 0) {
    lines.push(`  抽出 0 件 (規則の見直しが必要): ${report.removal.extract_empty.join(", ")}`);
  }
  for (const kind of ["all", "docs", "non_docs"] as const) {
    lines.push("", `[やり直し・リードタイム: ${kind}]`);
    for (const [item, s] of Object.entries(report.rework[kind])) {
      lines.push(
        statsLine(item, s, kind === "all" ? baseline?.[item as keyof BaselineRef] : undefined),
      );
    }
    for (const [item, s] of Object.entries(report.lead_time[kind])) {
      lines.push(
        statsLine(item, s, kind === "all" ? baseline?.[item as keyof BaselineRef] : undefined),
      );
    }
  }
  lines.push("", "[欠測 (指標ごと。0 ではない)]");
  for (const key of METRIC_KEYS) {
    const items = report.missing[key];
    if (items.length > 0)
      lines.push(`  ${key}: ${items.map((m) => `${m.reason}=${m.count}`).join(" ")}`);
  }
  return `${lines.join("\n")}\n`;
}

interface MigrationOptions {
  since?: string;
  until?: string;
  json?: boolean;
  baseline?: boolean;
}

/** 集計を実行して出力する。成功 0、invalid_window と取得の全面失敗は 1。対話しない・書き込まない。 */
export async function runMigrationMetrics(
  port: MetricsPort,
  options: MigrationOptions,
  write: (text: string) => void,
): Promise<number> {
  try {
    const since = await resolveBoundary(port, options.since, false);
    const until = await resolveBoundary(port, options.until, true);
    if (since && until && Date.parse(since) > Date.parse(until)) {
      throw new MetricsError("invalid_window", `invalid window: ${since} .. ${until}`);
    }
    const snapshot = await collectSnapshot(port, {
      ...(since ? { since } : {}),
      ...(until ? { until } : {}),
    });
    const times = snapshot.prs.map((p) => Date.parse(p.mergedAt));
    if (times.length === 0) {
      write("窓に merged PR がありません\n");
      return 1;
    }
    const report = computeMigrationMetrics(snapshot, {
      since: since ?? new Date(Math.min(...times)).toISOString(),
      until: until ?? new Date(Math.max(...times)).toISOString(),
    });
    write(
      options.json
        ? `${JSON.stringify(report, null, 2)}\n`
        : renderTable(report, options.baseline ? MANUAL_BASELINE : undefined),
    );
    return 0;
  } catch (error) {
    const code = error instanceof MetricsError ? error.code : "collect_failed";
    write(`${code}: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

/** `ut-tdd metrics migration` (読み取り専用)。Registered from src/cli/lint-gates.ts. */
export function registerMetricsCommands(program: Command): void {
  // `metrics` group は既存なら再利用し、無ければここで作って migration を登録する。
  const metrics =
    program.commands.find((c) => c.name() === "metrics") ??
    program.command("metrics").description("metrics");
  metrics
    .command("migration")
    .description("measure removal / rework / lead time of merged PRs (read-only)")
    .option("--since <date|sha>", "window start (default: latest 40 merged PRs)")
    .option("--until <date|sha>", "window end")
    .option("--json", "print the MetricsReport as JSON")
    .option(
      "--baseline",
      "show the difference from the 2026-10-09 manual baseline (reference only)",
    )
    .action(async (options: MigrationOptions) => {
      process.exitCode = await runMigrationMetrics(
        createGhMetricsPort(process.cwd()),
        options,
        (text) => process.stdout.write(text),
      );
    });
}
