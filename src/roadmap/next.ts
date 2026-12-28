/**
 * FR-082 `ut-tdd roadmap next` の選定 (issue #2082 の L6 `roadmap-next.md` §3〜§7)。
 * 純粋関数だけを置く。fs / network / 時計 / 乱数を読まない (L7 CANDIDATE-U-RMNEXT-020)。
 */

import type { DraftReadiness } from "./draft-readiness.ts";
import type { Roadmap, Stage } from "./schema.ts";

/** `--lane` の固定の集合 (FR-081 の `Stage.lane` と同じ列挙、L6 §7)。 */
export const LANES: readonly Stage["lane"][] = ["control", "claude", "codex"];
export type EntryStatus = "met" | "unmet" | "unknown";
export type StartStatus = "free" | "claimed" | "in-progress" | "unknown";

/** L6 §10 Q1: 工程 id から子孫の Issue 番号を引ける形 (FR-081 の実装が正確な形を固定する)。 */
export type StageMembers = Record<string, number[]>;

export interface IssueSnapshot {
  number: number;
  state: "OPEN" | "CLOSED";
  createdAt: string;
  labels: string[];
  parent: number | null;
  subIssueTotal: number;
  blockedBy: { number: number; state: "OPEN" | "CLOSED" }[];
  blockedByComplete: boolean;
  /** AC-046 対象 (forward ラベルまたは upstream_design 節)。対象のときだけ載せる。 */
  isAc046Target?: boolean;
  draftReadiness?: DraftReadiness;
}
export interface PrSnapshot {
  number: number;
  isDraft: boolean;
  labels: string[];
  body: string;
  closingIssues: number[];
}
export interface RoadmapNextInput {
  lane: string;
  issues: IssueSnapshot[];
  roadmap: Roadmap;
  members: StageMembers;
  entryStatus: Record<string, EntryStatus>;
  startStatus: Record<number, StartStatus>;
  prs: PrSnapshot[];
  unplannedPrFailAfter: string | null;
  exemptLabels: string[];
  nowMs: number;
}
export interface Envelope {
  fetchedAt: string;
  stale: boolean;
  stalls: string[] | null;
}
export type Priority = "P0" | "P1" | "P2" | "P3" | "none";
export type DecidedBy = "only-candidate" | "priority" | "createdAt" | "number";
export interface Selected {
  number: number;
  stage: string;
  priority: Priority;
  createdAt: string;
  candidateCount: number;
  decidedBy: DecidedBy;
  runnerUp: number | null;
}
export interface Reasoned {
  number: number;
  reason: string;
}
export interface Selection {
  lane: string;
  outcome: "selected" | "none";
  selected: Selected | null;
  candidates: number[];
  excluded: Reasoned[];
  orphans: Reasoned[];
  unplannedPrs: number[];
  unplannedFail: boolean;
}
export interface RoadmapNextResult {
  schema_version: "roadmap-next.v1";
  outcome: "selected" | "none" | "unavailable" | "roadmap-invalid";
  lane: string;
  selected: Selected | null;
  candidates: number[];
  excluded: Reasoned[];
  orphans: Reasoned[];
  unplannedPrs: number[];
  unplannedFail: boolean;
  stalls: string[] | null;
  source: { fetchedAt: string; stale: boolean };
}
export interface EntryDeps {
  runCommand: (argv: string[], timeoutMs: number) => { exit: number } | "timeout" | "error";
  oracleVerdict: (id: string) => "pass" | "fail" | "none" | "unknown";
  parentIssueState: (n: number) => "OPEN" | "CLOSED" | "unknown";
  stageById: (id: string) => Stage | undefined;
  /** 経過時間を測る時計 (ミリ秒)。入口の評価全体の 30 秒の残りを実際の経過から求める。純粋さのため注入する。 */
  nowMs: () => number;
}

export const NONE_LINE = "ready なし → control へ依頼";
export const UNAVAILABLE_LINE = "roadmap: unavailable (GitHub を読めず、取得済みの結果も無い)";
export const INVALID_LINE = "roadmap: invalid (正本を読めない。ut-tdd roadmap check を実行)";
export const STALLS_UNAVAILABLE_LINE = "stalls: unavailable (GitHub を読めない)";
/** 入口の command 1 件の上限と、入口の評価全体の上限 (L6 §4.1)。 */
export const ENTRY_COMMAND_TIMEOUT_MS = 10_000;
export const ENTRY_TOTAL_BUDGET_MS = 30_000;

export const DRAFT_EVIDENCE_REASON = "draft-evidence";
const PRIORITY_LABEL = /^priority:P([0-3])$/;
const LANE_LABEL = /^lane:(control|claude|codex)$/;
const REF_LINE = /^\s*(closes|fixes|resolves|refs)\b[:\s]*((#\d+[\s,]*)+)$/i;

function rankOf(labels: string[]): number {
  let rank = 4;
  for (const label of labels) {
    const m = PRIORITY_LABEL.exec(label);
    if (m) rank = Math.min(rank, Number(m[1]));
  }
  return rank;
}

function laneOf(labels: string[]): { lane: string } | { orphan: string } {
  const lanes = new Set<string>();
  for (const label of labels) {
    const m = LANE_LABEL.exec(label);
    if (m?.[1]) lanes.add(m[1]);
  }
  if (lanes.size === 0) return { orphan: "orphan:no-lane" };
  if (lanes.size > 1) return { orphan: "orphan:lane-ambiguous" };
  return { lane: [...lanes][0] as string };
}

/** 工程 id の辞書順で最初に当たる工程 (members に載るか、parent_issue に一致)。 */
function stageIndex(input: RoadmapNextInput): (n: number) => string | undefined {
  const ids = input.roadmap.stages.map((s) => s.id).sort();
  const byId = new Map(input.roadmap.stages.map((s) => [s.id, s]));
  return (n) =>
    ids.find((id) => byId.get(id)?.parent_issue === n || (input.members[id] ?? []).includes(n));
}

function orphanReason(issue: IssueSnapshot, stage: string | undefined): string | undefined {
  if (stage === undefined)
    return issue.parent === null ? "orphan:no-parent" : "orphan:stage-unresolved";
  const lane = laneOf(issue.labels);
  return "orphan" in lane ? lane.orphan : undefined;
}

function excludeReason(
  input: RoadmapNextInput,
  issue: IssueSnapshot,
  stage: string | undefined,
): string | undefined {
  if (issue.subIssueTotal > 0) return "container";
  const orphan = orphanReason(issue, stage);
  if (orphan !== undefined) return orphan;
  if (Number.isNaN(Date.parse(issue.createdAt))) return "created-invalid";
  const lane = laneOf(issue.labels);
  if ("lane" in lane && lane.lane !== input.lane) return "other-lane";
  // AC-046 (b) / UTV4-FR-035: AI が起草した draft は、人間が draft ラベルを外すまで着手できない。
  if (issue.labels.includes("draft")) return "draft";
  // AC-046 (e): draft が外れていても、起草元・確定設計・異 family PASS の根拠が ready でなければ着手できない。
  if (
    (issue.isAc046Target === true || issue.labels.includes("forward")) &&
    issue.draftReadiness?.state !== "ready"
  )
    return DRAFT_EVIDENCE_REASON;
  if (!issue.blockedByComplete || issue.blockedBy.some((b) => b.state === "OPEN"))
    return "dependency-unresolved";
  const entry = input.entryStatus[stage as string] ?? "unknown";
  if (entry !== "met") return entry === "unmet" ? "entry-unmet" : "entry-unknown";
  const start = input.startStatus[issue.number] ?? "unknown";
  if (start === "claimed" || start === "in-progress") return start;
  if (start !== "free") return "start-unknown";
  return undefined;
}

/** PR の本文から参照する Issue 番号を読む (code fence の中と `>` の引用行は読まない)。 */
export function referencedIssues(pr: PrSnapshot): number[] {
  const refs = new Set<number>(pr.closingIssues);
  let fenced = false;
  for (const line of pr.body.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced || /^\s*>/.test(line)) continue;
    const m = REF_LINE.exec(line);
    if (!m?.[2]) continue;
    for (const ref of m[2].matchAll(/#(\d+)/g)) refs.add(Number(ref[1]));
  }
  return [...refs];
}

function unplannedPrsOf(
  input: RoadmapNextInput,
  stageOf: (n: number) => string | undefined,
): number[] {
  const known = new Set(input.issues.map((i) => i.number));
  const exempt = new Set(input.exemptLabels);
  return input.prs
    .filter((pr) => !pr.labels.some((l) => exempt.has(l)))
    .filter((pr) => !referencedIssues(pr).some((n) => known.has(n) && stageOf(n) !== undefined))
    .map((pr) => pr.number)
    .sort((a, b) => a - b);
}

const byNumber = (a: Reasoned, b: Reasoned) => a.number - b.number;
const PRIORITIES: Priority[] = ["P0", "P1", "P2", "P3", "none"];

/** 次の 1 件を選ぶ (L6 §4)。 */
export function selectNext(input: RoadmapNextInput): Selection {
  const stageOf = stageIndex(input);
  const candidates: Array<{ issue: IssueSnapshot; rank: number; created: number; stage: string }> =
    [];
  const excluded: Reasoned[] = [];
  const orphans: Reasoned[] = [];
  for (const issue of input.issues) {
    if (issue.state !== "OPEN") continue;
    const stage = stageOf(issue.number);
    const orphan = orphanReason(issue, stage);
    if (orphan !== undefined) orphans.push({ number: issue.number, reason: orphan });
    const reason = excludeReason(input, issue, stage);
    if (reason !== undefined) {
      excluded.push({ number: issue.number, reason });
      continue;
    }
    candidates.push({
      issue,
      rank: rankOf(issue.labels),
      created: Date.parse(issue.createdAt),
      stage: stage as string,
    });
  }
  candidates.sort(
    (a, b) => a.rank - b.rank || a.created - b.created || a.issue.number - b.issue.number,
  );
  const unplannedPrs = unplannedPrsOf(input, stageOf);
  const failAfter =
    input.unplannedPrFailAfter === null ? Number.NaN : Date.parse(input.unplannedPrFailAfter);
  const unplannedFail = unplannedPrs.length > 0 && input.nowMs >= failAfter;
  const [first, second] = candidates;
  const selected: Selected | null =
    first === undefined
      ? null
      : {
          number: first.issue.number,
          stage: first.stage,
          priority: PRIORITIES[first.rank] as Priority,
          createdAt: first.issue.createdAt,
          candidateCount: candidates.length,
          decidedBy:
            second === undefined
              ? "only-candidate"
              : first.rank !== second.rank
                ? "priority"
                : first.created !== second.created
                  ? "createdAt"
                  : "number",
          runnerUp: second?.issue.number ?? null,
        };
  return {
    lane: input.lane,
    outcome: selected === null ? "none" : "selected",
    selected,
    candidates: candidates.map((c) => c.issue.number),
    excluded: excluded.sort(byNumber),
    orphans: orphans.sort(byNumber),
    unplannedPrs,
    unplannedFail,
  };
}

/** 選定に取得の包みを足して結果にする (L6 §3)。 */
export function buildReport(selection: Selection, envelope: Envelope): RoadmapNextResult {
  return {
    schema_version: "roadmap-next.v1",
    outcome: selection.outcome,
    lane: selection.lane,
    selected: selection.selected,
    candidates: selection.candidates,
    excluded: selection.excluded,
    orphans: selection.orphans,
    unplannedPrs: selection.unplannedPrs,
    unplannedFail: selection.unplannedFail,
    stalls: envelope.stalls,
    source: { fetchedAt: envelope.fetchedAt, stale: envelope.stale },
  };
}

/** 取得も cache も無いときの結果 (L6 §5)。 */
export function unavailableResult(lane: string): RoadmapNextResult {
  return {
    schema_version: "roadmap-next.v1",
    outcome: "unavailable",
    lane,
    selected: null,
    candidates: [],
    excluded: [],
    orphans: [],
    unplannedPrs: [],
    unplannedFail: false,
    stalls: null,
    source: { fetchedAt: "", stale: true },
  };
}

/** 正本が読めないときの結果 (L6 §5)。 */
export function invalidResult(lane: string): RoadmapNextResult {
  return {
    ...unavailableResult(lane),
    outcome: "roadmap-invalid",
    source: { fetchedAt: "", stale: false },
  };
}

function selectedLine(result: RoadmapNextResult): string {
  const s = result.selected as Selected;
  return `next: #${s.number} lane=${result.lane} stage=${s.stage} priority=${s.priority} created=${s.createdAt} candidates=${s.candidateCount} decided-by=${s.decidedBy} runner-up=${s.runnerUp === null ? "none" : `#${s.runnerUp}`}`;
}

/** 標準出力 (選定の結果だけ) と標準エラーの行 (L6 §5、§6)。 */
export function renderRoadmapNext(
  result: RoadmapNextResult,
  format: "text" | "json",
): { stdout: string; stderr: string[] } {
  const stderr: string[] = [];
  if (result.outcome === "selected" || result.outcome === "none") {
    for (const o of result.orphans) stderr.push(`warning: orphan #${o.number} ${o.reason}`);
    const kind = result.unplannedFail && !result.source.stale ? "fail" : "warning";
    for (const n of result.unplannedPrs) stderr.push(`${kind}: unplanned-pr #${n}`);
    for (const e of result.excluded)
      if (e.reason === DRAFT_EVIDENCE_REASON) stderr.push(`warning: draft-evidence #${e.number}`);
    if (result.stalls === null) stderr.push(STALLS_UNAVAILABLE_LINE);
    else stderr.push(...result.stalls);
  }
  if (format === "json") return { stdout: `${JSON.stringify(result)}\n`, stderr };
  const out: string[] = [];
  if (result.outcome === "selected") out.push(selectedLine(result));
  else if (result.outcome === "none") out.push(NONE_LINE);
  else if (result.outcome === "unavailable") out.push(UNAVAILABLE_LINE);
  else out.push(INVALID_LINE);
  if ((result.outcome === "selected" || result.outcome === "none") && result.source.stale)
    out.push(`stale: fetchedAt=${result.source.fetchedAt}`);
  return { stdout: `${out.join("\n")}\n`, stderr };
}

/** 終了コード (L6 §7)。引数の誤り (2) は CLI が取得の前に返す。 */
export function exitCodeOf(result: RoadmapNextResult): 0 | 1 | 2 | 3 {
  if (result.outcome === "roadmap-invalid") return 3;
  if (result.unplannedFail && !result.source.stale) return 1;
  return 0;
}

/** 工程の入口の評価 (L6 §4.1)。着手条件の直接の先行工程 (`start_after ?? depends_on`) だけを見る。 */
export function evaluateStageEntry(stage: Stage, deps: EntryDeps): EntryStatus {
  const results: EntryStatus[] = [];
  for (const id of stage.start_after ?? stage.depends_on) {
    const dep = deps.stageById(id);
    const state = dep === undefined ? "unknown" : deps.parentIssueState(dep.parent_issue);
    results.push(state === "CLOSED" ? "met" : state === "OPEN" ? "unmet" : "unknown");
  }
  const startedAt = deps.nowMs();
  for (const condition of stage.entry) {
    if (condition.kind === "oracle") {
      const verdict = deps.oracleVerdict(condition.id);
      results.push(verdict === "pass" ? "met" : verdict === "unknown" ? "unknown" : "unmet");
      continue;
    }
    const remaining = ENTRY_TOTAL_BUDGET_MS - (deps.nowMs() - startedAt);
    const timeoutMs = Math.min(ENTRY_COMMAND_TIMEOUT_MS, remaining);
    if (timeoutMs <= 0) {
      results.push("unknown");
      continue;
    }
    const outcome = deps.runCommand([...condition.argv], timeoutMs);
    results.push(typeof outcome === "string" ? "unknown" : outcome.exit === 0 ? "met" : "unmet");
  }
  if (results.includes("unmet")) return "unmet";
  if (results.includes("unknown")) return "unknown";
  return "met";
}
