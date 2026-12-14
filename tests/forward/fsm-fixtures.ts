import { HmacEvidenceAttestationIssuer } from "../../src/forward/adapters/hmac-evidence-attestation-authority.ts";
import {
  createRedactedCommandArgs,
  EvidenceRecord,
} from "../../src/forward/domain/evidence-record.ts";
import { eventDigest, reduceForward } from "../../src/forward/domain/reducer.ts";
import {
  edgeFor,
  FORWARD_EVENTS,
  FORWARD_STATES,
  type ForwardEventName,
  type ForwardState,
  TRANSITION_POLICY,
} from "../../src/forward/domain/transition-policy.ts";
import type { ForwardEvent } from "../../src/forward/domain/types.ts";
import { HmacEvidenceAttestationVerifier } from "../../src/forward/kernel/hmac-evidence-attestation-verifier.ts";

export const subject = {
  subjectId: "asset:344",
  subjectRevision: 1,
  sourceCommit: "a".repeat(40),
} as const;
export const now = "2026-08-20T12:00:00.000Z";
const keyMaterial = [
  {
    version: "v1",
    secret: Buffer.alloc(32, 7), // test-only deterministic fixture
    producers: ["human", "po", "codex", "claude", "ci"],
  },
] as const;
export const issuer = new HmacEvidenceAttestationIssuer("forward-test", "v1", keyMaterial);
export const verifier = new HmacEvidenceAttestationVerifier("forward-test", keyMaterial);

export function evidenceFor(eventName: ForwardEventName, producedAt = now, idSuffix = "") {
  const kinds =
    {
      plan: ["scope-approval"],
      "prepare-pair-freeze": ["pair-artifact-declaration", "design-pair-review"],
      "freeze-pair": ["pair-artifact-declaration", "design-pair-review"],
      "freeze-red": ["red-test-run"],
      "begin-implementation": ["pair-artifact-declaration", "red-test-run"],
      "complete-implementation": ["implementation-digest", "targeted-test-run"],
      "prepare-trace-freeze": ["trace-materialization"],
      "freeze-trace": ["trace-closure", "green-test-run"],
      "prepare-review": ["trace-closure", "green-test-run"],
      "submit-review": ["independent-review"],
      accept: ["independent-review", "gate-run"],
      archive: ["acceptance-decision", "retention-decision"],
      block: ["exception-context"],
      supersede: ["exception-context"],
      reject: ["exception-context"],
      reopen: ["exception-context"],
      resume: ["exception-context"],
    }[eventName] ?? [];
  return kinds.map((kind, index) => {
    const claims = claimsFor(kind, eventName);
    const created = EvidenceRecord.create(
      {
        evidenceId: `evidence:${eventName}:${index}${idSuffix}`,
        evidenceKind: kind as never,
        subjectId: subject.subjectId,
        subjectRevision: subject.subjectRevision,
        sourceCommit: subject.sourceCommit,
        commandArgs: createRedactedCommandArgs(["test", eventName]),
        claims: claims as never,
        outputDigest: "b".repeat(64),
        exitCode: kind === "red-test-run" ? 1 : 0,
        producer:
          kind === "scope-approval" ||
          kind === "acceptance-decision" ||
          kind === "retention-decision"
            ? "po"
            : kind === "design-pair-review" || kind === "independent-review"
              ? "claude"
              : kind === "pair-artifact-declaration" ||
                  kind === "implementation-digest" ||
                  kind === "exception-context"
                ? "codex"
                : "ci",
        producedAt,
      },
      issuer,
    );
    if (!created.ok) throw new Error(created.error.ruleId);
    return created.value;
  });
}

export function claimsFor(kind: string, eventName: ForwardEventName): unknown {
  switch (kind) {
    case "scope-approval":
      return { decision: "approved", approver: "po" };
    case "pair-artifact-declaration":
      return { artifactIds: ["design", "test"] };
    case "design-pair-review":
      return { verdict: "approved", reviewerId: "reviewer" };
    case "red-test-run":
      return {
        expectedFindingIds: ["red"],
        observedFindingIds: ["red"],
        todoCount: 0,
        skipCount: 0,
      };
    case "targeted-test-run":
    case "green-test-run":
      return { runnerId: "vitest", testIds: ["U-FSM-001"] };
    case "implementation-digest":
      return { implementationDigest: "c".repeat(64) };
    case "trace-materialization":
      return { traceIds: ["trace:344"] };
    case "trace-closure":
      return { orphanCount: 0, staleCount: 0, traceDigest: "d".repeat(64) };
    case "independent-review":
      return { verdict: "approved", reviewerId: "claude", reviewedAt: now };
    case "gate-run":
      return { gateIds: ["G5"], failedGateIds: [] };
    case "acceptance-decision":
      return { decision: "accepted", decidedBy: "po" };
    case "retention-decision":
      return { decision: "archive", decidedBy: "po" };
    case "exception-context":
      return {
        action: eventName,
        actor: "po",
        reason: "fixture reason",
        resumeState: "planned",
        ...(eventName === "supersede" ? { replacementSubjectId: "asset:replacement" } : {}),
      };
    default:
      return {};
  }
}

export function event(
  state: ForwardState,
  eventName: ForwardEventName,
  sequence: number,
  fromState?: ForwardState,
): ForwardEvent {
  const withoutDigest = {
    eventId: `event:${sequence}`,
    commandId: `command:${sequence}`,
    subjectId: subject.subjectId,
    subjectRevision: subject.subjectRevision,
    sourceCommit: subject.sourceCommit,
    sequence,
    event: eventName,
    fromState:
      fromState ??
      (eventName === "archive" ? "accepted" : state === "planned" ? "proposed" : state),
    toState: state,
    evidenceIds: [],
    payloadDigest: "e".repeat(64),
  } satisfies Omit<ForwardEvent, "digest">;
  return {
    ...withoutDigest,
    digest: eventDigest(withoutDigest),
  };
}

export function terminalEvents(): ForwardEvent[] {
  const path: readonly [ForwardState, ForwardEventName, ForwardState][] = [
    ["planned", "plan", "proposed"],
    ["pair_freeze_ready", "prepare-pair-freeze", "planned"],
    ["pair_frozen", "freeze-pair", "pair_freeze_ready"],
    ["red_frozen", "freeze-red", "pair_frozen"],
    ["implementing", "begin-implementation", "red_frozen"],
    ["implementation_complete", "complete-implementation", "implementing"],
    ["trace_freeze_ready", "prepare-trace-freeze", "implementation_complete"],
    ["trace_frozen", "freeze-trace", "trace_freeze_ready"],
    ["review_ready", "prepare-review", "trace_frozen"],
    ["reviewed", "submit-review", "review_ready"],
    ["accepted", "accept", "reviewed"],
    ["archived", "archive", "accepted"],
  ];
  return path.map(([state, eventName, fromState], index) =>
    event(state, eventName, index + 1, fromState),
  );
}

export function generatedSequence(seed: number): ForwardEvent[] {
  const count = seed % 65;
  let state: ForwardState = "proposed";
  let value = (seed + 1) >>> 0;
  const events: ForwardEvent[] = [];
  for (let index = 0; index < count; index += 1) {
    value = (Math.imul(value, 1_664_525) + 1_013_904_223) >>> 0;
    const eventName = FORWARD_EVENTS[value % FORWARD_EVENTS.length];
    const edge = edgeFor(state, eventName);
    const toState = edge?.to ?? FORWARD_STATES[(value >>> 8) % FORWARD_STATES.length];
    events.push(event(toState, eventName, index + 1, state));
    state = toState;
  }
  return events;
}

export function shrinkInvalidSequence(events: readonly ForwardEvent[]): ForwardEvent[] {
  let shortest = [...events];
  for (let length = 1; length <= events.length; length += 1) {
    const candidate = events.slice(0, length);
    if (!reduceForward(candidate).ok) {
      shortest = [...candidate];
      break;
    }
  }
  return shortest;
}

export function eventsForState(target: ForwardState): ForwardEvent[] {
  if (target === "proposed") return [];
  const queue: { readonly state: ForwardState; readonly path: readonly ForwardEventName[] }[] = [
    { state: "proposed", path: [] },
  ];
  const seen = new Set<ForwardState>(["proposed"]);
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) break;
    for (const spec of TRANSITION_POLICY) {
      if (!spec.from.includes(current.state) || seen.has(spec.to)) continue;
      const path = [...current.path, spec.event];
      if (spec.to === target) {
        let state: ForwardState = "proposed";
        return path.map((eventName, index) => {
          const nextState = edgeFor(state, eventName)?.to;
          if (!nextState) throw new Error(`fixture edge missing: ${state}:${eventName}`);
          const next = event(nextState, eventName, index + 1, state);
          state = nextState;
          return next;
        });
      }
      seen.add(spec.to);
      queue.push({ state: spec.to, path });
    }
  }
  throw new Error(`fixture state is unreachable: ${target}`);
}

export function exceptionContext(eventName: ForwardEventName) {
  if (!["block", "supersede", "reject", "reopen", "resume"].includes(eventName)) return undefined;
  return {
    action: eventName as "block" | "supersede" | "reject" | "reopen" | "resume",
    actor: "po",
    reason: "matrix fixture",
    subjectRevision: subject.subjectRevision,
    sourceCommit: subject.sourceCommit,
    replacementSubjectId: "asset:replacement",
  };
}
