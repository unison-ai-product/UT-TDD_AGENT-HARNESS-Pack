// #2524: 失敗したジョブだけの再実行 (partial rerun) で、再実行しなかった単位の証跡をどの attempt から読むか。
// 契約: dev/docs/design/harness/L6-function-design/ci-unit-selection.md §13「失敗したジョブだけの再実行と attempt の解決」。
// 純関数で、ファイル・git・時刻を読まない。I/O は ci-unit-selection-run.ts (読む側) と dev/scripts/ci-unit-done.mjs (書く側) が担う。
// 完了印 (`unit-done-*`) は、そのジョブが全 step を成功で終えた attempt の証跡である。権限を足さずに (jobs API を読まずに)、
// 完了印と §5 の `needs` で、単位ごとに受け入れてよい attempt を証明する。
import { createHash } from "node:crypto";
import { UNITS, type Unit } from "./ci-unit-selection.ts";

/** 枠: 単位と job index の組。6 単位と Windows の 3 shard から成る固定の集合で、artifact の有無からは作らない。 */
export interface UnitFrame {
  frame: string;
  unit: Unit;
  job_index: number | null;
}
const WINDOWS_SHARDS = [0, 1, 2] as const;
export const UNIT_FRAMES: readonly UnitFrame[] = UNITS.flatMap((unit): UnitFrame[] =>
  unit === "harness-check-windows"
    ? WINDOWS_SHARDS.map((i) => ({ frame: `${unit}-${i}`, unit, job_index: i }))
    : [{ frame: unit, unit, job_index: null }],
);
/** vitest の報告を作り得る単位。ほかの単位の完了印は `report_digest` が常に null である。 */
const REPORT_UNITS: readonly Unit[] = [
  "harness-check-static",
  "harness-check-linux",
  "harness-check-windows",
];

export interface UnitDoneMarker {
  head_sha: string;
  run_id: number;
  run_attempt: number;
  unit: Unit;
  job_index: number | null;
  lane: string;
  report_digest: string | null;
}
/** download した artifact。`content` は artifact の中のただ 1 つのファイルのバイト列 (0 件・2 件以上・読めないなら null)。 */
export interface UnitArtifact {
  name: string;
  content: Uint8Array | null;
}
export interface AttemptCurrent {
  head_sha: string;
  run_id: number;
  run_attempt: number;
  lane: string;
}
export interface SourceAttempt {
  unit: Unit;
  attempt: number;
}
export type AttemptResolution =
  | {
      ok: true;
      frames: { frame: string; unit: Unit; attempt: number }[];
      reports: { unit: Unit; frame: string; attempt: number; report: unknown }[];
      source_attempts: SourceAttempt[];
    }
  | { ok: false; reason: "unit_head_mismatch" | "attempt_source_unproven"; affected: string[] };

const KINDS = ["unit-report-", "unit-done-", "unit-expected-"] as const;
type Kind = "report" | "done" | "expected";
const ATTEMPT = /^[1-9][0-9]*$/;
const DIGEST = /^[0-9a-f]{64}$/;

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** 完了印の中身を作る (書く側)。報告を作らない単位に報告を渡す・固定の枠に無い組は throw する。 */
export function buildUnitDoneMarker(input: {
  head_sha: string;
  run_id: number;
  run_attempt: number;
  unit: string;
  job_index: number | null;
  lane: string;
  report: Uint8Array | null;
}): UnitDoneMarker {
  const frame = UNIT_FRAMES.find((f) => f.unit === input.unit && f.job_index === input.job_index);
  if (!frame) throw new Error(`unit done marker: unknown frame ${input.unit}/${input.job_index}`);
  if (input.report && !REPORT_UNITS.includes(frame.unit))
    throw new Error(`unit done marker: ${frame.unit} does not produce a report`);
  if (!Number.isInteger(input.run_id) || !Number.isInteger(input.run_attempt))
    throw new Error("unit done marker: run id and attempt must be integers");
  return {
    head_sha: input.head_sha,
    run_id: input.run_id,
    run_attempt: input.run_attempt,
    unit: frame.unit,
    job_index: frame.job_index,
    lane: input.lane,
    report_digest: input.report ? sha256(input.report) : null,
  };
}

type Parsed = { kind: Kind; frame: UnitFrame; attempt: number; content: Uint8Array | null };
type Denial = { at: string; reason: "unit_head_mismatch" | "attempt_source_unproven" };

/** 規則 1: 名前を解釈する。接頭辞が無ければ対象外 (null)、解釈できない・範囲外・枠に無いなら denial。 */
function parseName(artifact: UnitArtifact, current: AttemptCurrent): Parsed | Denial | null {
  const prefix = KINDS.find((k) => artifact.name.startsWith(k));
  if (!prefix) return null;
  const rest = artifact.name.slice(prefix.length);
  const cut = rest.lastIndexOf("-attempt-");
  const frame = cut < 0 ? undefined : UNIT_FRAMES.find((f) => f.frame === rest.slice(0, cut));
  const text = cut < 0 ? "" : rest.slice(cut + "-attempt-".length);
  const attempt = Number(text);
  if (!frame || !ATTEMPT.test(text) || attempt > current.run_attempt)
    return { at: artifact.name, reason: "attempt_source_unproven" };
  const kind = prefix.slice("unit-".length, -1) as Kind;
  return { kind, frame, attempt, content: artifact.content };
}

function parseJson(content: Uint8Array | null): unknown {
  if (!content) return undefined;
  try {
    return JSON.parse(Buffer.from(content).toString("utf8"));
  } catch {
    return undefined;
  }
}

/** 規則 2: 完了印の中身を、現 run と名前に照らす。 */
function markerDenial(item: Parsed, current: AttemptCurrent): Denial["reason"] | null {
  const m = parseJson(item.content) as Partial<UnitDoneMarker> | undefined;
  if (!m || typeof m !== "object") return "attempt_source_unproven";
  if (m.run_id !== current.run_id || m.head_sha !== current.head_sha) return "unit_head_mismatch";
  const digestOk =
    m.report_digest === null ||
    (typeof m.report_digest === "string" &&
      DIGEST.test(m.report_digest) &&
      REPORT_UNITS.includes(item.frame.unit));
  const same =
    m.run_attempt === item.attempt &&
    m.unit === item.frame.unit &&
    m.job_index === item.frame.job_index &&
    m.lane === current.lane;
  return same && digestOk ? null : "attempt_source_unproven";
}

type FrameOutcome =
  | { ok: true; attempt: number; report: unknown | null }
  | { ok: false; reason: Denial["reason"] };

/** 規則 2〜5: 1 枠の attempt `s` と、読む報告を決める。 */
function resolveFrame(items: Parsed[], current: AttemptCurrent): FrameOutcome {
  const dones = items.filter((i) => i.kind === "done");
  const denials = dones.map((d) => markerDenial(d, current)).filter((r) => r !== null);
  if (denials.includes("unit_head_mismatch")) return { ok: false, reason: "unit_head_mismatch" };
  if (denials.length > 0 || dones.length === 0)
    return { ok: false, reason: "attempt_source_unproven" };
  // 数で比べる (辞書順・列挙順・最初の 1 件では選ばない)
  const s = Math.max(...dones.map((d) => d.attempt));
  const unproven = { ok: false, reason: "attempt_source_unproven" } as const;
  // 規則 4: s より新しい attempt で、そのジョブが走って成功で終わらなかった
  if (items.some((i) => i.kind !== "done" && i.attempt > s)) return unproven;
  const marker = parseJson(dones.find((d) => d.attempt === s)?.content ?? null) as UnitDoneMarker;
  const reports = items.filter((i) => i.kind === "report" && i.attempt === s);
  // 規則 5: 読む報告は attempt s のものだけ。digest が完了印と一致しなければ deny
  if (marker.report_digest === null)
    return reports.length === 0 ? { ok: true, attempt: s, report: null } : unproven;
  const content = reports[0]?.content;
  if (reports.length !== 1 || !content || sha256(content) !== marker.report_digest) return unproven;
  const report = parseJson(content);
  return report === undefined ? unproven : { ok: true, attempt: s, report };
}

/** L6 §13 `resolveUnitAttempts`。全枠を判定し、拒否した枠をすべて affected に出す (最初の 1 枠で止めない)。 */
export function resolveUnitAttempts(
  artifacts: readonly UnitArtifact[],
  current: AttemptCurrent,
): AttemptResolution {
  const denials: Denial[] = [];
  const byFrame = new Map<string, Parsed[]>();
  for (const artifact of artifacts) {
    const parsed = parseName(artifact, current);
    if (!parsed) continue;
    if ("reason" in parsed) denials.push(parsed);
    else byFrame.set(parsed.frame.frame, [...(byFrame.get(parsed.frame.frame) ?? []), parsed]);
  }
  const frames: { frame: string; unit: Unit; attempt: number }[] = [];
  const reports: { unit: Unit; frame: string; attempt: number; report: unknown }[] = [];
  for (const f of UNIT_FRAMES) {
    const outcome = resolveFrame(byFrame.get(f.frame) ?? [], current);
    if (!outcome.ok) {
      denials.push({ at: f.frame, reason: outcome.reason });
      continue;
    }
    frames.push({ frame: f.frame, unit: f.unit, attempt: outcome.attempt });
    if (outcome.report !== null)
      reports.push({
        unit: f.unit,
        frame: f.frame,
        attempt: outcome.attempt,
        report: outcome.report,
      });
  }
  if (denials.length > 0)
    return {
      ok: false,
      reason: denials.some((d) => d.reason === "unit_head_mismatch")
        ? "unit_head_mismatch"
        : "attempt_source_unproven",
      affected: [...new Set(denials.map((d) => d.at))].sort(),
    };
  // 規則 6: 単位の attempt は、その単位の枠の s の最大 (Windows は 3 shard の最大)
  const source_attempts = UNITS.map((unit) => ({
    unit,
    attempt: Math.max(...frames.filter((f) => f.unit === unit).map((f) => f.attempt)),
  }));
  return { ok: true, frames, reports, source_attempts };
}
