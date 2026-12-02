import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { loadIfPresent } from "./human-free-acceptance-fixtures.ts";
import {
  DEFAULT_ENVELOPE,
  type EntryDeps,
  type Envelope,
  type IssueSpec,
  type RoadmapNextInput,
  type RoadmapNextResult,
  type Selection,
  type Stage,
} from "./roadmap-next-red-fixture.ts";
import { headSnapshotRoot } from "./workspace-roots.ts";

/** FR-082 Red の共通 helper。実装 (src/roadmap/*) には依存せず、module が無い間は空の namespace を返す。 */
export type Rendered = { stdout: string; stderr: string[] };
export type NextApi = {
  selectNext?: (input: RoadmapNextInput) => Selection;
  buildReport?: (selection: Selection, envelope: Envelope) => RoadmapNextResult;
  renderRoadmapNext?: (result: RoadmapNextResult, format: "text" | "json") => Rendered;
  exitCodeOf?: (result: RoadmapNextResult) => number;
  evaluateStageEntry?: (stage: Stage, deps: EntryDeps) => "met" | "unmet" | "unknown";
};

export const NEXT_PATH = "src/roadmap/next.ts";
export const NEXT_SPEC = ["..", "..", "src", "roadmap", "next.ts"].join("/");
export const INPUTS_PATH = "src/roadmap/next-inputs.ts";
export const INPUTS_SPEC = ["..", "..", "src", "roadmap", "next-inputs.ts"].join("/");
export const CLI_PATH = "src/cli/roadmap.ts";
export const CLI_SPEC = ["..", "..", "src", "cli", "roadmap.ts"].join("/");
export const loadNext = () => import(/* @vite-ignore */ NEXT_SPEC);
export const loadInputs = () => import(/* @vite-ignore */ INPUTS_SPEC);
export const loadCli = () => import(/* @vite-ignore */ CLI_SPEC);

export async function api(): Promise<Required<NextApi>> {
  const m = await loadIfPresent<NextApi>(NEXT_PATH, loadNext);
  expect(m.selectNext).toBeTypeOf("function");
  expect(m.buildReport).toBeTypeOf("function");
  expect(m.renderRoadmapNext).toBeTypeOf("function");
  expect(m.exitCodeOf).toBeTypeOf("function");
  expect(m.evaluateStageEntry).toBeTypeOf("function");
  return m as Required<NextApi>;
}

export interface Run {
  selection: Selection;
  result: RoadmapNextResult;
  text: Rendered;
  json: Rendered;
  exit: number;
}

export async function run(
  input: RoadmapNextInput,
  envelope: Envelope = DEFAULT_ENVELOPE,
): Promise<Run> {
  const m = await api();
  const selection = m.selectNext(input);
  const result = m.buildReport(selection, envelope);
  return {
    selection,
    result,
    text: m.renderRoadmapNext(result, "text"),
    json: m.renderRoadmapNext(result, "json"),
    exit: m.exitCodeOf(result),
  };
}

export const lines = (stdout: string): string[] =>
  (stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout).split("\n");
export const spec = (number: number, over: Partial<IssueSpec> = {}): IssueSpec => ({
  number,
  ...over,
});
export const reasonOf = (r: Run, n: number): string | undefined =>
  r.result.excluded.find((e) => e.number === n)?.reason;

/** 001 の基準の入力: #101 P2 2026-11-01、#102 P0 2026-11-20。 */
export function baseSpecs(): IssueSpec[] {
  return [
    spec(101, { priority: "priority:P2", createdAt: "2026-11-01T00:00:00Z" }),
    spec(102, { priority: "priority:P0", createdAt: "2026-11-20T00:00:00Z" }),
  ];
}

/** 010 の入力 (すべて除外に当たる)。 */
export function emptyQueueSpecs(): IssueSpec[] {
  return [
    spec(101, { state: "CLOSED" }),
    spec(102, { blockedBy: [{ number: 190, state: "OPEN" }] }),
    spec(110, { start: "claimed" }),
    spec(105, { start: "in-progress" }),
    spec(103, { subIssueTotal: 1 }),
    spec(120, { start: "claimed" }),
    spec(121, { stage: "S02" }),
    spec(130, { start: "claimed" }),
    spec(131, { state: "CLOSED" }),
    spec(132, { start: "in-progress" }),
    spec(140, { stage: "S02" }),
    spec(141, { blockedBy: [{ number: 191, state: "OPEN" }] }),
    spec(190, { stage: "S03" }),
    spec(191, { stage: "S03" }),
  ];
}

export function readIfPresent(path: string): string | undefined {
  try {
    return readFileSync(join(headSnapshotRoot(), path), "utf8");
  } catch {
    return undefined;
  }
}
