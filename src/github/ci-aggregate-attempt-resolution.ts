import { createHash } from "node:crypto";

export type AggregateName = "node-generation" | "windows-lane" | "windows-shard";
export interface AggregateArtifact {
  name: string;
  bytes: Uint8Array;
}
export interface AggregateAttemptContext {
  run_id: string;
  run_attempt: number;
  head_sha: string;
  workflow_revision: string;
  subject_revision: string;
  needs: readonly {
    job: string;
    result: "success" | "failure" | "cancelled" | "skipped" | "missing";
  }[];
  windows_lane: "full" | "doc";
}
export type AggregateSlotResolution =
  | {
      ok: true;
      selected: readonly {
        aggregate: AggregateName;
        slot: string;
        attempt: number;
        evidence: unknown;
      }[];
    }
  | {
      ok: false;
      reason: "attempt_binding_mismatch" | "attempt_source_unproven" | "malformed_evidence";
      affected: readonly string[];
    };

const slots: Record<AggregateName, readonly string[]> = {
  "node-generation": ["linux", "windows"],
  "windows-lane": ["linux", "windows-1", "windows-2", "windows-3"],
  "windows-shard": ["1/3", "2/3", "3/3"],
};
const prefixes: Record<AggregateName, string> = {
  "node-generation": "node-generation",
  "windows-lane": "harness-lane",
  "windows-shard": "windows-shard",
};
const naming =
  /^(node-generation|harness-lane|windows-shard)-([a-z0-9/-]+)-run-([0-9]+)-attempt-([1-9][0-9]*)\.(evidence|success)\.json$/;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const parse = (bytes: Uint8Array): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};
const deny = (
  reason: Exclude<AggregateSlotResolution, { ok: true }>["reason"],
  affected: readonly string[],
): AggregateSlotResolution => ({ ok: false, reason, affected: [...new Set(affected)] });

type AggregateItem = AggregateArtifact & {
  aggregate: AggregateName;
  slot: string;
  run: string;
  attempt: number;
  kind: "evidence" | "success";
};

type SelectedAggregate = {
  aggregate: AggregateName;
  slot: string;
  attempt: number;
  evidence: unknown;
};

function currentContextIsValid(current: AggregateAttemptContext): boolean {
  return Boolean(
    current &&
      typeof current.run_id === "string" &&
      current.run_id &&
      Number.isSafeInteger(current.run_attempt) &&
      current.run_attempt >= 1 &&
      /^[a-f0-9]{40}$/.test(current.head_sha) &&
      current.workflow_revision === current.head_sha &&
      current.subject_revision === current.head_sha &&
      ["full", "doc"].includes(current.windows_lane),
  );
}

function requiredNeedFailures(current: AggregateAttemptContext): string[] {
  const required = [
    "classify",
    "harness-check-pr-discipline",
    "harness-check-static",
    "harness-check-linux",
    "harness-check-windows",
    "node-generation-linux",
    "node-generation-windows",
  ];
  return required.filter((job) => {
    const matches = current.needs.filter((item) => item.job === job);
    return matches.length !== 1 || matches[0]?.result !== "success";
  });
}

function collectAggregateItems(
  artifacts: readonly AggregateArtifact[],
  current: AggregateAttemptContext,
): {
  items: AggregateItem[];
  malformed: string[];
  bindingMismatch: string[];
  sourceUnproven: string[];
} {
  const items: AggregateItem[] = [];
  const malformed: string[] = [];
  const bindingMismatch: string[] = [];
  const sourceUnproven: string[] = [];
  for (const artifact of artifacts) {
    const match = naming.exec(artifact.name);
    if (!match) {
      if (/^(node-generation|harness-lane|windows-shard)-/.test(artifact.name))
        malformed.push(artifact.name);
      continue;
    }
    const [, prefix, slot, run, attemptText, kindText] = match;
    const aggregate = (Object.keys(prefixes) as AggregateName[]).find(
      (key) => prefixes[key] === prefix,
    );
    const attempt = Number(attemptText);
    const key = `${aggregate ?? prefix}/${slot}/attempt-${attempt}`;
    if (!aggregate || !slots[aggregate].includes(slot) || !Number.isSafeInteger(attempt)) {
      malformed.push(key);
      continue;
    }
    if (attempt > current.run_attempt) {
      sourceUnproven.push(key);
      continue;
    }
    if (run !== current.run_id) {
      bindingMismatch.push(key);
      continue;
    }
    items.push({
      ...artifact,
      aggregate,
      slot,
      run,
      attempt,
      kind: kindText === "success" ? "success" : "evidence",
    });
  }
  return { items, malformed, bindingMismatch, sourceUnproven };
}

function collectPresentAggregates(
  items: readonly AggregateItem[],
  current: AggregateAttemptContext,
) {
  const present = new Set(items.map((item) => item.aggregate));
  return (["node-generation", "windows-lane", "windows-shard"] as AggregateName[]).filter(
    (aggregate) =>
      present.has(aggregate) && (aggregate !== "windows-shard" || current.windows_lane === "full"),
  );
}

function validateSlotEvidence(input: {
  aggregate: AggregateName;
  slot: string;
  items: readonly AggregateItem[];
  current: AggregateAttemptContext;
  selected: SelectedAggregate[];
  sourceUnproven: string[];
  malformedPayload: string[];
  payloadBinding: string[];
}): void {
  const { aggregate, slot, items, current } = input;
  const files = items.filter((item) => item.aggregate === aggregate && item.slot === slot);
  const markers = files.filter((item) => item.kind === "success");
  const evidenceFiles = files.filter((item) => item.kind === "evidence");
  const key = `${aggregate}/${slot}`;
  if (
    !markers.length ||
    markers.length !== new Set(markers.map((item) => item.attempt)).size ||
    evidenceFiles.length !== new Set(evidenceFiles.map((item) => item.attempt)).size
  ) {
    input.sourceUnproven.push(key);
    return;
  }
  const maxMarker = Math.max(...markers.map((item) => item.attempt));
  if (files.some((item) => item.kind === "evidence" && item.attempt > maxMarker)) {
    input.sourceUnproven.push(key);
    return;
  }
  const marker = markers.find((item) => item.attempt === maxMarker);
  const evidence = evidenceFiles.find((item) => item.attempt === maxMarker);
  const markerBody = marker ? parse(marker.bytes) : null;
  if (
    !markerBody ||
    !evidence ||
    markerBody.schema_version !== "ci-aggregate-success.v1" ||
    markerBody.aggregate !== aggregate ||
    markerBody.slot !== slot ||
    markerBody.evidence_name !== evidence.name ||
    markerBody.evidence_sha256 !== sha256(evidence.bytes)
  ) {
    input.malformedPayload.push(key);
    return;
  }
  if (
    markerBody.run_id !== current.run_id ||
    markerBody.run_attempt !== maxMarker ||
    markerBody.head_sha !== current.head_sha
  ) {
    input.payloadBinding.push(key);
    return;
  }
  const body = parse(evidence.bytes);
  if (!body) {
    input.malformedPayload.push(key);
    return;
  }
  const bodyHead = aggregate === "node-generation" ? body.workflow_revision : body.head_sha;
  if (
    body.run_id !== current.run_id ||
    bodyHead !== current.head_sha ||
    body.run_attempt !== maxMarker
  ) {
    input.payloadBinding.push(key);
    return;
  }
  if (!aggregatePayloadMatches({ aggregate, slot, marker: markerBody, body, current })) {
    input.malformedPayload.push(key);
    return;
  }
  input.selected.push({ aggregate, slot, attempt: maxMarker, evidence: body });
}

function aggregatePayloadMatches(input: {
  aggregate: AggregateName;
  slot: string;
  marker: Record<string, unknown>;
  body: Record<string, unknown>;
  current: AggregateAttemptContext;
}): boolean {
  const { aggregate, slot, marker, body, current } = input;
  if (aggregate === "node-generation")
    return (
      marker.workflow_revision === current.workflow_revision &&
      marker.subject_revision === current.subject_revision &&
      body.lane === slot &&
      body.workflow_revision === current.workflow_revision &&
      body.subject_revision === current.subject_revision
    );
  if (aggregate === "windows-lane") return body.leg === slot && marker.lane === body.lane;
  return body.shard === slot && marker.shard === slot;
}

function addCurrentDocShards(input: {
  items: readonly AggregateItem[];
  current: AggregateAttemptContext;
  selected: SelectedAggregate[];
  sourceUnproven: string[];
  malformedPayload: string[];
}): void {
  for (const slot of slots["windows-shard"]) {
    const files = input.items.filter(
      (item) =>
        item.aggregate === "windows-shard" &&
        item.slot === slot &&
        item.attempt === input.current.run_attempt,
    );
    const evidenceFiles = files.filter((item) => item.kind === "evidence");
    const markers = files.filter((item) => item.kind === "success");
    if (
      (evidenceFiles.length > 0 || markers.length > 0) &&
      (evidenceFiles.length !== 1 || markers.length !== 1)
    )
      input.sourceUnproven.push(`windows-shard/${slot}`);
    if (evidenceFiles.length !== 1 || markers.length !== 1) continue;
    const evidence = evidenceFiles[0];
    const markerArtifact = markers[0];
    if (!evidence || !markerArtifact) {
      input.sourceUnproven.push(`windows-shard/${slot}`);
      continue;
    }
    const marker = parse(markerArtifact.bytes);
    const body = parse(evidence.bytes);
    if (
      !marker ||
      !body ||
      marker.evidence_name !== evidence.name ||
      marker.evidence_sha256 !== sha256(evidence.bytes) ||
      marker.aggregate !== "windows-shard" ||
      marker.slot !== slot ||
      marker.run_id !== input.current.run_id ||
      marker.run_attempt !== input.current.run_attempt ||
      marker.head_sha !== input.current.head_sha ||
      body.run_id !== input.current.run_id ||
      body.head_sha !== input.current.head_sha ||
      body.run_attempt !== input.current.run_attempt ||
      body.shard !== slot
    ) {
      input.malformedPayload.push(`windows-shard/${slot}`);
      continue;
    }
    input.selected.push({
      aggregate: "windows-shard",
      slot,
      attempt: input.current.run_attempt,
      evidence: body,
    });
  }
}

export function resolveAggregateSlots(
  artifacts: readonly AggregateArtifact[],
  current: AggregateAttemptContext,
): AggregateSlotResolution {
  if (!currentContextIsValid(current)) return deny("malformed_evidence", ["current"]);
  const failedNeeds = requiredNeedFailures(current);
  if (failedNeeds.length) return deny("attempt_source_unproven", failedNeeds);

  const collected = collectAggregateItems(artifacts, current);
  if (collected.malformed.length) return deny("malformed_evidence", collected.malformed);
  if (collected.bindingMismatch.length)
    return deny("attempt_binding_mismatch", collected.bindingMismatch);
  const { items, sourceUnproven } = collected;

  const selected: SelectedAggregate[] = [];
  const malformedPayload: string[] = [];
  const payloadBinding: string[] = [];
  for (const aggregate of collectPresentAggregates(items, current)) {
    for (const slot of slots[aggregate]) {
      validateSlotEvidence({
        aggregate,
        slot,
        items,
        current,
        selected,
        sourceUnproven,
        malformedPayload,
        payloadBinding,
      });
    }
  }
  if (sourceUnproven.length) return deny("attempt_source_unproven", sourceUnproven);
  if (payloadBinding.length) return deny("attempt_binding_mismatch", payloadBinding);
  if (malformedPayload.length) return deny("malformed_evidence", malformedPayload);
  // A doc-lane current-attempt shard is retained for U-CISHARD-014; prior shards are ignored.
  if (current.windows_lane === "doc")
    addCurrentDocShards({ items, current, selected, sourceUnproven, malformedPayload });
  if (sourceUnproven.length) return deny("attempt_source_unproven", sourceUnproven);
  if (malformedPayload.length) return deny("malformed_evidence", malformedPayload);
  return { ok: true, selected };
}
