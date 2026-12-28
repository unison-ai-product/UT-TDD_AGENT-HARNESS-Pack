import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { checkRoadmap } from "./check.ts";
import { loadRoadmap } from "./load.ts";
import {
  deriveStageMembers,
  type IssueResolver,
  type StageMember,
  type SubIssueSource,
  verifyParents,
} from "./remote.ts";
import type { Catalog, Roadmap, RoadmapIo, Violation } from "./schema.ts";

export type CheckResult = { exitCode: 0 | 1 | 3 | 4; violations: Violation[] };

/** 終了符号: 0 = 違反なし、1 = 違反あり、3 = 検査不能 (fail-close)、4 = `--offline` で親を確認していない。 */
export async function runRoadmapCheck(input: {
  path: string;
  io: RoadmapIo;
  catalog: Catalog;
  resolver: IssueResolver;
  offline?: boolean;
  cwd?: string;
}): Promise<CheckResult> {
  const loaded = loadRoadmap(input.path, input.io);
  if (loaded.kind === "unreadable") return { exitCode: 3, violations: [] };
  if (loaded.kind === "violations") return { exitCode: 1, violations: loaded.violations };
  const violations = checkRoadmap(loaded.roadmap, input.catalog);
  if (violations.length > 0) return { exitCode: 1, violations };
  if (input.offline) return { exitCode: 4, violations: [] };
  const parents = await verifyParents(loaded.roadmap, input.resolver);
  if (parents.kind === "unavailable") return { exitCode: 3, violations: [] };
  return parents.violations.length > 0
    ? { exitCode: 1, violations: parents.violations }
    : { exitCode: 0, violations: [] };
}

export type StatusOutput = {
  fetchedAt?: string;
  stale: boolean;
  snapshot?: "fresh" | "cache" | "none";
  stages: (StageMember & {
    lane: string;
    depends_on: string[];
    start_after?: string[];
    entry: unknown[];
    exit: unknown[];
  })[];
};
export type StatusResult = { exitCode: 0 | 1 | 3; output: StatusOutput; violations?: Violation[] };

function describeStages(roadmap: Roadmap, members: StageMember[] | null): StatusOutput["stages"] {
  return roadmap.stages.map((stage, i) => ({
    id: stage.id,
    parent_issue: stage.parent_issue,
    members: members?.[i]?.members ?? null,
    open: members?.[i]?.open ?? null,
    closed: members?.[i]?.closed ?? null,
    lane: stage.lane,
    depends_on: stage.depends_on,
    ...(stage.start_after === undefined ? {} : { start_after: stage.start_after }),
    entry: stage.entry,
    exit: stage.exit,
  }));
}

function readCache(cachePath: string): StatusOutput | null {
  try {
    const cached = JSON.parse(readFileSync(cachePath, "utf8")) as StatusOutput;
    return Array.isArray(cached.stages) && typeof cached.fetchedAt === "string" ? cached : null;
  } catch {
    return null;
  }
}

/**
 * 現在地。出力が本体で、書くのは成功時の cache (gitignore された実行時の保存結果) だけ。
 * 条件を満たしているかの評価も command の実行もしない。GitHub を読めないときは保存結果を stale で出す。
 */
export async function runRoadmapStatus(input: {
  path: string;
  io: RoadmapIo;
  catalog: Catalog;
  source: SubIssueSource;
  cachePath: string;
  now: () => Date;
  cwd?: string;
}): Promise<StatusResult> {
  const empty: StatusOutput = { stale: true, snapshot: "none", stages: [] };
  const loaded = loadRoadmap(input.path, input.io);
  if (loaded.kind === "unreadable") return { exitCode: 3, output: empty };
  if (loaded.kind === "violations")
    return { exitCode: 1, output: empty, violations: loaded.violations };
  const violations = checkRoadmap(loaded.roadmap, input.catalog);
  if (violations.length > 0) return { exitCode: 1, output: empty, violations };
  const derived = await deriveStageMembers(loaded.roadmap, input.source);
  if (derived.ok) {
    const output: StatusOutput = {
      fetchedAt: input.now().toISOString(),
      stale: false,
      snapshot: "fresh",
      stages: describeStages(loaded.roadmap, derived.stages),
    };
    mkdirSync(dirname(input.cachePath), { recursive: true });
    writeFileSync(input.cachePath, `${JSON.stringify(output, null, 2)}\n`);
    return { exitCode: 0, output };
  }
  const cached = readCache(input.cachePath);
  if (cached) return { exitCode: 0, output: { ...cached, stale: true, snapshot: "cache" } };
  return {
    exitCode: 0,
    output: { stale: true, snapshot: "none", stages: describeStages(loaded.roadmap, null) },
  };
}
