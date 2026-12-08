import type { Command } from "commander";
import { checkRoadmap, loadRoadmap, ROADMAP_RELATIVE_PATH } from "../roadmap/canonical.ts";
import { exitCodeOf, invalidResult, LANES, renderRoadmapNext } from "../roadmap/next.ts";
import type { Catalog, RoadmapIo } from "../roadmap/schema.ts";

/** `ut-tdd roadmap next` の使い方の文 (L6 roadmap-next §7 の 1: 3 つの lane を示す)。 */
export const ROADMAP_NEXT_USAGE = `usage: ut-tdd roadmap next --lane <${LANES.join("|")}> [--json]`;

/** `--lane` がちょうど 1 つで、固定の集合 (control / claude / codex) のどれかなら、その lane。 */
export function parseLane(values: string[]): string | undefined {
  if (values.length !== 1) return undefined;
  const lane = values[0] as string;
  return (LANES as readonly string[]).includes(lane) ? lane : undefined;
}

/**
 * `ut-tdd roadmap next --lane <lane>` (UTV4-FR-082、issue #2082)。`roadmap` の command から登録する。
 * io と catalog は `roadmap check` と同じものを受け取り、引数を検証するまで呼ばない。
 */
export function registerRoadmapNextCommand(
  roadmap: Command,
  deps: { io: () => RoadmapIo; catalog: () => Catalog },
): void {
  roadmap
    .command("next")
    .description("その lane が次にやる 1 件と理由を、決まった規則で出す (FR-082)")
    .option(
      "--lane <lane>",
      `lane (${LANES.join(" / ")})`,
      (value: string, previous: string[]) => [...previous, value],
      [] as string[],
    )
    .option("--json", "JSON output")
    .action((opts: { lane: string[]; json?: boolean }) => {
      // L6 §7 の 1: 引数の誤りは正本の読み込みと取得の前に判定し、取得せずに終了コード 2 で終わる。
      const lane = parseLane(opts.lane);
      if (lane === undefined) {
        process.stderr.write(
          `${ROADMAP_NEXT_USAGE}\n--lane は ${LANES.join(" / ")} のどれか 1 つを 1 回だけ指定する\n`,
        );
        process.exitCode = 2;
        return;
      }
      // L6 §8: 正本は取得より先に現行の file で読む。欠陥があれば取得もキャッシュも使わず roadmap-invalid。
      const loaded = loadRoadmap(ROADMAP_RELATIVE_PATH, deps.io());
      if (loaded.kind !== "ok" || checkRoadmap(loaded.roadmap, deps.catalog()).length > 0) {
        const result = invalidResult(lane);
        const out = renderRoadmapNext(result, opts.json === true ? "json" : "text");
        process.stdout.write(out.stdout);
        process.exitCode = exitCodeOf(result);
        return;
      }
      // 取得の層 (next-inputs.ts) は、snapshot の形と入口を定める契約の補足 (#2125) の後に実装する。
      // それまでは選定へ進まない。空の結果 (ready なし) や unavailable に見せないため標準出力には出さない。
      process.stderr.write(
        "roadmap next: 取得の層 (next-inputs.ts、#2125) が未実装のため、選定できない\n",
      );
      process.exitCode = 3;
    });
}
