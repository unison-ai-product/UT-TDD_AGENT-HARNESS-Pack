/**
 * FR-082 `ut-tdd roadmap next` の取得の層 (issue #2125、L6 `roadmap-next.md` §8)。
 *
 * GitHub の取得、snapshot (`.ut-tdd/state/roadmap-snapshot.json`) の読み書き、入口の評価の
 * command の実行を port として持つ。選定は `next.ts` の純粋関数に任せる。`loadRoadmapNext` は
 * 例外を投げない (取得の失敗で session の開始を止めず、終了コードを失敗にしない。L6 §7)。
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { POST_MERGE_COMMAND_TIMEOUT_MS } from "../feedback/post-merge-backstop.ts";
import { formatStallLines } from "../handover/stall-detection.ts";
import { createStallPorts } from "../handover/stall-inputs.ts";
import { loadStalls, type StallLoadPorts } from "../handover/stall-load.ts";
import { createDraftEvidencePorts } from "./draft-evidence.ts";
import type { DraftEvidencePorts } from "./draft-readiness.ts";
import {
  buildReport,
  type EntryDeps,
  type IssueSnapshot,
  type PrSnapshot,
  type RoadmapNextResult,
  referencedIssues,
  type StartStatus,
  selectNext,
  unavailableResult,
} from "./next.ts";
import {
  createGhGraphqlRunner,
  type FetchedInput,
  type FetchOptions,
  fetchRoadmapNextInput,
  type GraphqlRunner,
  type SnapshotInput,
  type StartFacts,
} from "./next-fetch.ts";
import type { deriveStageMembers } from "./remote.ts";
import type { Roadmap } from "./schema.ts";

/** snapshot の形の版 (L6 §8.1)。値が完全一致しない snapshot は無いものとして扱う。 */
export const ROADMAP_SNAPSHOT_SCHEMA_VERSION = "roadmap-snapshot.v1";
export const ROADMAP_SNAPSHOT_RELATIVE_PATH = join(".ut-tdd", "state", "roadmap-snapshot.json");
/** GitHub の取得全体の予算 (L6 §8、`POST_MERGE_COMMAND_TIMEOUT_MS` と同じ 10 秒)。 */
export const ROADMAP_FETCH_TIMEOUT_MS = POST_MERGE_COMMAND_TIMEOUT_MS;

export interface RoadmapSnapshot {
  schema_version: typeof ROADMAP_SNAPSHOT_SCHEMA_VERSION;
  fetchedAt: string;
  input: SnapshotInput;
  stalls: string[] | null;
}

export interface RoadmapNextPorts {
  /** 取得。失敗・途中の失敗・予算の超過は throw する (部分の結果を返さない)。 */
  fetchInput: (timeoutMs: number) => Promise<FetchedInput>;
  /** snapshot の file の中身。無い・読めないときは undefined。 */
  readSnapshot: () => string | undefined;
  /** 原子的に書く (書きかけを読ませない)。 */
  writeSnapshot: (text: string) => void;
  clock: () => number;
}

type Json = Record<string, unknown>;

function record(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};
}
function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === "string");

function isReadiness(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.state === "ready") return true;
  return (
    (value.state === "blocked" || value.state === "unknown") && typeof value.reason === "string"
  );
}

function isIssue(value: unknown): value is IssueSnapshot {
  if (!isRecord(value)) return false;
  return (
    Number.isInteger(value.number) &&
    (value.state === "OPEN" || value.state === "CLOSED") &&
    typeof value.createdAt === "string" &&
    isStringArray(value.labels) &&
    (value.parent === null || Number.isInteger(value.parent)) &&
    Number.isInteger(value.subIssueTotal) &&
    Array.isArray(value.blockedBy) &&
    value.blockedBy.every(
      (b) =>
        isRecord(b) && Number.isInteger(b.number) && (b.state === "OPEN" || b.state === "CLOSED"),
    ) &&
    typeof value.blockedByComplete === "boolean" &&
    // 本文を持たない snapshot では対象の識別を復元できない。欠落は形の不一致 (cache 無し) にする。
    typeof value.isAc046Target === "boolean" &&
    (value.draftReadiness === undefined || isReadiness(value.draftReadiness))
  );
}

function isPr(value: unknown): value is PrSnapshot {
  if (!isRecord(value)) return false;
  return (
    Number.isInteger(value.number) &&
    typeof value.isDraft === "boolean" &&
    isStringArray(value.labels) &&
    typeof value.body === "string" &&
    Array.isArray(value.closingIssues) &&
    value.closingIssues.every((n) => Number.isInteger(n))
  );
}

function isValueMap(value: unknown, values: readonly string[]): boolean {
  return isRecord(value) && Object.values(value).every((v) => values.includes(v as string));
}

function isInput(value: unknown): value is SnapshotInput {
  if (!isRecord(value)) return false;
  const roadmap = record(value.roadmap);
  return (
    Array.isArray(value.issues) &&
    value.issues.every(isIssue) &&
    roadmap.schema_version === "ut-tdd.roadmap/v1" &&
    Array.isArray(roadmap.stages) &&
    isRecord(value.members) &&
    Object.values(value.members).every(
      (m) => Array.isArray(m) && m.every((n) => Number.isInteger(n)),
    ) &&
    isValueMap(value.entryStatus, ["met", "unmet", "unknown"]) &&
    isValueMap(value.startStatus, ["free", "claimed", "in-progress", "unknown"]) &&
    Array.isArray(value.prs) &&
    value.prs.every(isPr) &&
    (value.unplannedPrFailAfter === null || typeof value.unplannedPrFailAfter === "string") &&
    isStringArray(value.exemptLabels)
  );
}

/** L6 §8.1 の読み込みの検証。形が違えば undefined (cache が無いものとして扱う)。純粋関数。 */
export function parseRoadmapSnapshot(text: string): RoadmapSnapshot | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(raw)) return undefined;
  if (raw.schema_version !== ROADMAP_SNAPSHOT_SCHEMA_VERSION) return undefined;
  if (typeof raw.fetchedAt !== "string" || Number.isNaN(Date.parse(raw.fetchedAt)))
    return undefined;
  if (!(raw.stalls === null || isStringArray(raw.stalls))) return undefined;
  if (!isInput(raw.input)) return undefined;
  return raw as unknown as RoadmapSnapshot;
}

/** snapshot の file の中身 (key の順は型の宣言順)。 */
export function serializeRoadmapSnapshot(snapshot: RoadmapSnapshot): string {
  const i = snapshot.input;
  const input: SnapshotInput = {
    issues: i.issues,
    roadmap: i.roadmap,
    members: i.members,
    entryStatus: i.entryStatus,
    startStatus: i.startStatus,
    prs: i.prs,
    unplannedPrFailAfter: i.unplannedPrFailAfter,
    exemptLabels: i.exemptLabels,
  };
  return `${JSON.stringify({
    schema_version: ROADMAP_SNAPSHOT_SCHEMA_VERSION,
    fetchedAt: snapshot.fetchedAt,
    input,
    stalls: snapshot.stalls,
  })}\n`;
}

/**
 * L6 §8 の取得と再生。正本の読み込みと `checkRoadmap` は呼び出し側 (CLI) が取得の前に済ませる。
 * 取得に成功すれば snapshot を書いて選定する。失敗すれば snapshot だけから (取得時点の `roadmap`
 * と `members` で) 今回の lane と nowMs を与えて再選定し、stale にする。どちらも無ければ unavailable。
 */
export async function loadRoadmapNext(
  ports: RoadmapNextPorts,
  request: { lane: string; nowMs: number },
): Promise<RoadmapNextResult> {
  let fetched: FetchedInput;
  let fetchedAt: string;
  try {
    fetchedAt = new Date(ports.clock()).toISOString();
    fetched = await ports.fetchInput(ROADMAP_FETCH_TIMEOUT_MS);
  } catch {
    return replay(ports, request);
  }
  try {
    ports.writeSnapshot(
      serializeRoadmapSnapshot({
        schema_version: ROADMAP_SNAPSHOT_SCHEMA_VERSION,
        fetchedAt,
        input: fetched.input,
        stalls: fetched.stalls,
      }),
    );
  } catch {
    // snapshot の書き込みの失敗は、今回の結果に影響させない。
  }
  const selection = selectNext({ ...fetched.input, lane: request.lane, nowMs: request.nowMs });
  return buildReport(selection, { fetchedAt, stale: false, stalls: fetched.stalls });
}

/** cache の ready を開始許可に再利用しない (L6 draft-issue-readiness §3)。 */
function staleReadiness(issue: IssueSnapshot): IssueSnapshot {
  return issue.isAc046Target === true || issue.labels.includes("forward")
    ? {
        ...issue,
        isAc046Target: true,
        draftReadiness: { state: "unknown", reason: "stale-snapshot" },
      }
    : issue;
}

function replay(
  ports: RoadmapNextPorts,
  request: { lane: string; nowMs: number },
): RoadmapNextResult {
  let snapshot: RoadmapSnapshot | undefined;
  try {
    const text = ports.readSnapshot();
    snapshot = text === undefined ? undefined : parseRoadmapSnapshot(text);
  } catch {
    snapshot = undefined;
  }
  if (snapshot === undefined || Date.parse(snapshot.fetchedAt) > request.nowMs) {
    return unavailableResult(request.lane);
  }
  try {
    const selection = selectNext({
      ...snapshot.input,
      issues: snapshot.input.issues.map(staleReadiness),
      lane: request.lane,
      nowMs: request.nowMs,
    });
    return buildReport(selection, {
      fetchedAt: snapshot.fetchedAt,
      stale: true,
      stalls: snapshot.stalls,
    });
  } catch {
    // 形の検証を通っても選定できない snapshot は、無いものとして扱う。
    return unavailableResult(request.lane);
  }
}

/**
 * 入口の command を shell を通さずに実行する (L6 §4.1 の 2)。`argv[0] = ut-tdd` は、実行中の CLI の
 * 入口 (`process.execPath` と `cliEntry`。既定は `process.argv[1]`) で起動する。
 */
export function createEntryCommandRunner(
  cwd: string,
  cliEntry: string | undefined = process.argv[1],
): EntryDeps["runCommand"] {
  return (argv, timeoutMs) => {
    const [head, ...rest] = argv;
    if (head === undefined) return "error";
    if (head === "ut-tdd" && cliEntry === undefined) return "error";
    const [file, args] =
      head === "ut-tdd" ? [process.execPath, [cliEntry as string, ...rest]] : [head, rest];
    const run = spawnSync(file, args, {
      cwd,
      timeout: timeoutMs,
      shell: false,
      stdio: "ignore",
      windowsHide: true,
    });
    if ((run.error as { code?: string } | undefined)?.code === "ETIMEDOUT") return "timeout";
    if (run.error !== undefined || run.status === null) return "error";
    return { exit: run.status };
  };
}

/**
 * FR-005 の二重着手の検査 (L6 §8.3)。上から判定し、最初に当たったものが結果。
 * assignee を取得できない Issue は unknown、assignee ありは claimed、open の PR が参照すれば in-progress、
 * それ以外は free。key は open の全件 (順に依らない)。
 */
export function deriveStartStatus(facts: StartFacts): Record<number, StartStatus> {
  const referenced = new Set<number>();
  for (const pr of facts.prs) for (const n of referencedIssues(pr)) referenced.add(n);
  const result: Record<number, StartStatus> = {};
  for (const { number } of facts.open) {
    const assigned = facts.assignees[number];
    if (assigned === undefined) result[number] = "unknown";
    else if (assigned.length > 0) result[number] = "claimed";
    else result[number] = referenced.has(number) ? "in-progress" : "free";
  }
  return result;
}

/**
 * FR-083 の取得と `formatStallLines`。取得の予算 (`remainingMs`) で打ち切る。取得できない、または
 * FR-083 自身のキャッシュの古い結果 (stale) は null (古い滞留を新しい取得時刻で保存しない)。
 */
export function stallLinesFrom(
  ports: StallLoadPorts,
  nowMs: number,
  remainingMs: number,
): string[] | null {
  const clamped: StallLoadPorts = {
    ...ports,
    fetchGithub: (timeoutMs) => ports.fetchGithub(Math.min(timeoutMs, remainingMs)),
  };
  const loaded = loadStalls(clamped, nowMs);
  return "unavailable" in loaded || loaded.stale ? null : formatStallLines(loaded.items);
}

export interface RoadmapNextPortOptions {
  graphql?: GraphqlRunner;
  clock?: () => number;
  startCheck?: FetchOptions["startCheck"];
  runCommand?: EntryDeps["runCommand"];
  stallPorts?: StallLoadPorts;
  derive?: typeof deriveStageMembers;
  draftEvidence?: DraftEvidencePorts;
}

/** `loadRoadmapNext` に渡す実 port。snapshot は `<repoRoot>/.ut-tdd/state/roadmap-snapshot.json`。 */
export function createRoadmapNextPorts(
  repoRoot: string,
  roadmap: Roadmap,
  options: RoadmapNextPortOptions = {},
): RoadmapNextPorts {
  const clock = options.clock ?? Date.now;
  const path = join(repoRoot, ROADMAP_SNAPSHOT_RELATIVE_PATH);
  return {
    clock,
    fetchInput: (timeoutMs) =>
      fetchRoadmapNextInput(
        {
          graphql: options.graphql ?? createGhGraphqlRunner(repoRoot),
          roadmap,
          clock,
          startCheck: options.startCheck ?? deriveStartStatus,
          runCommand: options.runCommand ?? createEntryCommandRunner(repoRoot),
          stalls: (left) =>
            stallLinesFrom(options.stallPorts ?? createStallPorts(repoRoot), clock(), left),
          derive: options.derive,
          draftEvidence: options.draftEvidence ?? createDraftEvidencePorts(repoRoot),
        },
        timeoutMs,
      ),
    readSnapshot: () => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return undefined;
      }
    },
    writeSnapshot: (text) => {
      mkdirSync(dirname(path), { recursive: true });
      const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      writeFileSync(temporary, text, "utf8");
      renameSync(temporary, path);
    },
  };
}

export {
  createGhGraphqlRunner,
  DEFAULT_EXEMPT_LABELS,
  type FetchedInput,
  type FetchOptions,
  fetchRoadmapNextInput,
  type GraphqlRunner,
  indexedSubIssueSource,
  type SnapshotInput,
} from "./next-fetch.ts";
