import { type ChangeLane, classifyChangeLane } from "../shared/change-lane.ts";

export const WINDOWS_SHARD_IDS = ["1/3", "2/3", "3/3"] as const;
const LANE_LEGS = ["linux", "windows-1", "windows-2", "windows-3"] as const;

interface RunBinding {
  run_id: string;
  run_attempt: number;
  head_sha: string;
}

interface LaneEvidence extends RunBinding {
  leg: string;
  lane: ChangeLane;
}

interface ShardEvidence extends RunBinding {
  shard: string;
  file_count: number;
  result: "success" | "failure" | "cancelled" | "skipped";
}

export interface WindowsShardAggregateInput {
  expected: RunBinding;
  selectedAttempts?: {
    lane: Partial<Record<(typeof LANE_LEGS)[number], number>>;
    shard: Partial<Record<(typeof WINDOWS_SHARD_IDS)[number], number>>;
  };
  changedPaths: readonly string[] | null;
  laneEvidence: readonly unknown[];
  shardEvidence: readonly unknown[];
}

type WindowsShardAggregateRejection =
  | "attempt_source_unproven"
  | "malformed_evidence"
  | "attempt_binding_mismatch"
  | "lane_evidence_mismatch"
  | "windows_shard_set_mismatch"
  | "invalid_windows_shard_outcome";

export type WindowsShardAggregateResult =
  | { ok: true; lane: "full" | "doc" }
  | { ok: false; reason: WindowsShardAggregateRejection; affected: readonly string[] };

function reject(
  reason: WindowsShardAggregateRejection,
  affected: readonly string[] = [],
): WindowsShardAggregateResult {
  return { ok: false, reason, affected: [...new Set(affected)] };
}

function isEvidenceObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBoundEvidence(value: unknown): value is Record<string, unknown> & RunBinding {
  return (
    isEvidenceObject(value) &&
    typeof value.run_id === "string" &&
    value.run_id.length > 0 &&
    typeof value.run_attempt === "number" &&
    Number.isSafeInteger(value.run_attempt) &&
    value.run_attempt > 0 &&
    typeof value.head_sha === "string" &&
    /^[a-f0-9]{40}$/.test(value.head_sha)
  );
}

function isLaneEvidence(value: unknown): value is LaneEvidence {
  return (
    isBoundEvidence(value) &&
    typeof value.leg === "string" &&
    value.leg.length > 0 &&
    (value.lane === "full" || value.lane === "doc")
  );
}

function isShardEvidence(value: unknown): value is ShardEvidence {
  return (
    isBoundEvidence(value) &&
    typeof value.shard === "string" &&
    value.shard.length > 0 &&
    typeof value.file_count === "number" &&
    Number.isFinite(value.file_count) &&
    (value.result === "success" ||
      value.result === "failure" ||
      value.result === "cancelled" ||
      value.result === "skipped")
  );
}

function knownIdentities(values: readonly unknown[], key: "leg" | "shard"): string[] {
  return values.flatMap((value) => {
    if (!isEvidenceObject(value)) return [];
    const id = value[key];
    return typeof id === "string" && id.length > 0 ? [id] : [];
  });
}

function matchesBinding(expected: RunBinding, evidence: RunBinding): boolean {
  return evidence.run_id === expected.run_id && evidence.head_sha === expected.head_sha;
}

function selectedAttemptProblems(input: WindowsShardAggregateInput): string[] {
  const selected = input.selectedAttempts ?? {
    lane: Object.fromEntries(LANE_LEGS.map((leg) => [leg, input.expected.run_attempt])),
    shard: Object.fromEntries(
      WINDOWS_SHARD_IDS.map((shard) => [shard, input.expected.run_attempt]),
    ),
  };
  if (!selected?.lane || !selected.shard) return ["selectedAttempts"];
  const laneKeys = Object.keys(selected.lane);
  const shardKeys = Object.keys(selected.shard);
  const invalid = [
    ...laneKeys.filter((key) => !LANE_LEGS.includes(key as (typeof LANE_LEGS)[number])),
    ...shardKeys.filter(
      (key) => !WINDOWS_SHARD_IDS.includes(key as (typeof WINDOWS_SHARD_IDS)[number]),
    ),
  ];
  for (const leg of LANE_LEGS) {
    const attempt = selected.lane[leg];
    if (
      typeof attempt !== "number" ||
      !Number.isSafeInteger(attempt) ||
      attempt < 1 ||
      attempt > input.expected.run_attempt
    )
      invalid.push(leg);
  }
  for (const shard of shardKeys) {
    const attempt = selected.shard[shard as (typeof WINDOWS_SHARD_IDS)[number]];
    if (
      typeof attempt !== "number" ||
      !Number.isSafeInteger(attempt) ||
      attempt < 1 ||
      attempt > input.expected.run_attempt
    )
      invalid.push(shard);
  }
  if (classifyChangeLane(input.changedPaths ?? []).lane === "full") {
    for (const shard of WINDOWS_SHARD_IDS) if (!(shard in selected.shard)) invalid.push(shard);
  }
  return invalid;
}

function setProblems(expected: readonly string[], observed: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const id of observed) counts.set(id, (counts.get(id) ?? 0) + 1);
  const invalid = expected.filter((id) => counts.get(id) !== 1);
  const unexpected = [...counts.keys()].filter((id) => !expected.includes(id));
  return [...invalid, ...unexpected];
}

export function admitWindowsShardAggregate({
  expected,
  selectedAttempts,
  changedPaths,
  laneEvidence,
  shardEvidence,
}: WindowsShardAggregateInput): WindowsShardAggregateResult {
  if (!isBoundEvidence(expected)) return reject("malformed_evidence");
  const effectiveSelectedAttempts = selectedAttempts ?? {
    lane: Object.fromEntries(LANE_LEGS.map((leg) => [leg, expected.run_attempt])),
    shard: Object.fromEntries(WINDOWS_SHARD_IDS.map((shard) => [shard, expected.run_attempt])),
  };
  const sourceProblems = selectedAttemptProblems({
    expected,
    selectedAttempts: effectiveSelectedAttempts,
    changedPaths,
    laneEvidence,
    shardEvidence,
  });
  if (sourceProblems.length > 0) return reject("attempt_source_unproven", sourceProblems);
  if (!laneEvidence.every(isLaneEvidence) || !shardEvidence.every(isShardEvidence)) {
    return reject("malformed_evidence", [
      ...knownIdentities(
        laneEvidence.filter((evidence) => !isLaneEvidence(evidence)),
        "leg",
      ),
      ...knownIdentities(
        shardEvidence.filter((evidence) => !isShardEvidence(evidence)),
        "shard",
      ),
    ]);
  }

  const unbound = [
    ...laneEvidence
      .filter(
        (evidence) =>
          !matchesBinding(expected, evidence) ||
          (LANE_LEGS.includes(evidence.leg as (typeof LANE_LEGS)[number]) &&
            evidence.run_attempt !==
              effectiveSelectedAttempts.lane[evidence.leg as (typeof LANE_LEGS)[number]]),
      )
      .map(({ leg }) => leg),
    ...shardEvidence
      .filter(
        (evidence) =>
          !matchesBinding(expected, evidence) ||
          (WINDOWS_SHARD_IDS.includes(evidence.shard as (typeof WINDOWS_SHARD_IDS)[number]) &&
            evidence.run_attempt !==
              effectiveSelectedAttempts.shard[
                evidence.shard as (typeof WINDOWS_SHARD_IDS)[number]
              ]),
      )
      .map(({ shard }) => shard),
  ];
  if (unbound.length > 0) return reject("attempt_binding_mismatch", unbound);

  const lane = classifyChangeLane(changedPaths ?? []).lane;
  const laneProblems = [
    ...setProblems(
      LANE_LEGS,
      laneEvidence.map(({ leg }) => leg),
    ),
    ...laneEvidence.filter((evidence) => evidence.lane !== lane).map(({ leg }) => leg),
  ];
  if (laneProblems.length > 0) return reject("lane_evidence_mismatch", laneProblems);

  const observedShards = shardEvidence.map(({ shard }) => shard);
  if (lane === "doc") {
    return observedShards.length === 0
      ? { ok: true, lane }
      : reject("lane_evidence_mismatch", observedShards);
  }

  const shardProblems = setProblems(WINDOWS_SHARD_IDS, observedShards);
  if (shardProblems.length > 0) return reject("windows_shard_set_mismatch", shardProblems);

  const invalidOutcomes = shardEvidence
    .filter(
      ({ result, file_count }) =>
        result !== "success" || !Number.isInteger(file_count) || file_count <= 0,
    )
    .map(({ shard }) => shard);
  return invalidOutcomes.length === 0
    ? { ok: true, lane }
    : reject("invalid_windows_shard_outcome", invalidOutcomes);
}
