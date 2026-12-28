import { spawnSync } from "node:child_process";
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
  deps: { io: () => RoadmapIo; catalog: () => Catalog; root: () => string },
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
    .action(async (opts: { lane: string[]; json?: boolean }) => {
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
      // L6 §8: 取得し、失敗したら snapshot から再生する。どちらも無ければ unavailable (終了コード 0)。
      // 取得の層 (gh / FR-083 の取得を含む) は、引数と正本の検査を通った後にだけ読み込む。
      const { createRoadmapNextPorts, loadRoadmapNext } = await import("../roadmap/next-inputs.ts");
      const result = await loadRoadmapNext(createRoadmapNextPorts(deps.root(), loaded.roadmap), {
        lane,
        nowMs: Date.now(),
      });
      const out = renderRoadmapNext(result, opts.json === true ? "json" : "text");
      process.stdout.write(out.stdout);
      for (const line of out.stderr) process.stderr.write(`${line}\n`);
      process.exitCode = exitCodeOf(result);
    });
}

/** `session start` で `roadmap next` の子 process を待つ上限 (L6 §8.4 の 2。同期の取得も確実に打ち切る)。 */
export const SESSION_START_ROADMAP_NEXT_TIMEOUT_MS = 10_000;

/** `UT_TDD_LANE` (`<lane>` または `<lane>/<role>`) の `/` より前が lane の値のときだけ返す (L6 §8.4 の 1)。 */
export function laneFromEnv(value: string | undefined): string | undefined {
  const lane = value?.split("/")[0];
  return lane !== undefined && (LANES as readonly string[]).includes(lane) ? lane : undefined;
}

export interface RoadmapNextChild {
  status: number | null;
  stdout: string;
  stderr: string;
  /** 起動失敗・timeout などの理由 (正常終了なら undefined)。 */
  error?: string;
}

export interface SessionStartRoadmapNextInput {
  /** `UT_TDD_LANE` の値。 */
  laneEnv: string | undefined;
  /** 取得の注入点 (L6 §8.4 の 2。既定は子 process の `ut-tdd roadmap next --lane <lane>`)。 */
  roadmapNext: (lane: string) => RoadmapNextChild;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

/**
 * `session start` からの `roadmap next` (L6 §8.4、L7 `026`)。lane を決められなければ呼ばない。
 * 例外・終了コード 1 / 2 / 3・10 秒の超過のどれでも例外を投げず、`session start` を続行させる
 * (終了コードは継承しない)。失敗は標準エラーの 1 行 `roadmap next: skipped (<理由>)` に留める。
 */
export function runSessionStartRoadmapNext(input: SessionStartRoadmapNextInput): void {
  const lane = laneFromEnv(input.laneEnv);
  if (lane === undefined) return;
  try {
    const child = input.roadmapNext(lane);
    input.stdout(child.stdout);
    input.stderr(child.stderr);
    const reason = child.error ?? (child.status === 0 ? undefined : `exit ${child.status}`);
    if (reason !== undefined) input.stderr(`roadmap next: skipped (${reason})\n`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    input.stderr(`roadmap next: skipped (${reason.split(/\r?\n/)[0]})\n`);
  }
}

/** 既定の注入点: 同じ CLI の `roadmap next` を子 process で、10 秒の上限つきで起動する。 */
export function spawnRoadmapNext(
  repoRoot: string,
  lane: string,
  entry: string = process.argv[1] ?? "",
): RoadmapNextChild {
  const run = spawnSync(process.execPath, [entry, "roadmap", "next", "--lane", lane], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: SESSION_START_ROADMAP_NEXT_TIMEOUT_MS,
    windowsHide: true,
  });
  const error = run.error
    ? (run.error as NodeJS.ErrnoException).code === "ETIMEDOUT"
      ? "timeout"
      : run.error.message
    : undefined;
  return { status: run.status, stdout: run.stdout ?? "", stderr: run.stderr ?? "", error };
}

/** `session start` の配線 (cli.ts から 1 行で呼ぶ)。 */
export function sessionStartRoadmapNext(repoRoot: string): void {
  runSessionStartRoadmapNext({
    laneEnv: process.env.UT_TDD_LANE,
    roadmapNext: (lane) => spawnRoadmapNext(repoRoot, lane),
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  });
}
