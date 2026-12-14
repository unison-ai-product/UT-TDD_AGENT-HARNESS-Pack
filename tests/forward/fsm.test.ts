import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import { registerForwardWorkflowCommands } from "../../src/forward/adapters/cli-registrar.ts";
import { ForwardEvidencePolicy } from "../../src/forward/application/forward-evidence-policy.ts";
import {
  type ForwardTransitionRequest,
  ForwardWorkflowApplication,
} from "../../src/forward/application/forward-workflow.ts";
import { reduceForward } from "../../src/forward/domain/reducer.ts";
import {
  edgeFor,
  FORWARD_EVENTS,
  FORWARD_STATES,
  type ForwardEventName,
  type ForwardState,
  TRANSITION_POLICY,
} from "../../src/forward/domain/transition-policy.ts";
import type {
  ForwardEvent,
  ForwardReduction,
  ForwardSubject,
} from "../../src/forward/domain/types.ts";
import { ForwardWorkflow } from "../../src/forward/domain/workflow.ts";
import type {
  ForwardLedgerAppend,
  ForwardLedgerLoad,
  ForwardLedgerPort,
} from "../../src/forward/ports/forward-ledger.ts";
import type {
  ForwardProjectionPort,
  ForwardProjectionResult,
} from "../../src/forward/ports/forward-projection.ts";

function key(subject: ForwardSubject): string {
  return `${subject.subjectId}:${subject.subjectRevision}:${subject.sourceCommit}`;
}

class InMemoryForwardLedger implements ForwardLedgerPort {
  readonly appended: ForwardEvent[] = [];
  private readonly events = new Map<string, ForwardEvent[]>();
  private readonly options: { readonly unavailable?: boolean };
  constructor(options: { readonly unavailable?: boolean } = {}) {
    this.options = options;
  }
  isAvailable(): boolean {
    return !this.options.unavailable;
  }
  reconstruct(subject: ForwardSubject): ForwardLedgerLoad {
    if (!this.isAvailable())
      return { ok: false, ruleId: "forward-ledger-unavailable", exitCode: 3 };
    return { ok: true, events: Object.freeze([...(this.events.get(key(subject)) ?? [])]) };
  }
  findByCommand(subject: ForwardSubject, commandId: string): ForwardEvent | null {
    return (
      (this.events.get(key(subject)) ?? []).find((event) => event.commandId === commandId) ?? null
    );
  }
  append(event: ForwardEvent): ForwardLedgerAppend {
    if (!this.isAvailable())
      return { ok: false, ruleId: "forward-ledger-unavailable", exitCode: 3 };
    const bucket = this.events.get(key(event)) ?? [];
    const existing = bucket.find((candidate) => candidate.commandId === event.commandId);
    if (existing)
      return existing.digest === event.digest
        ? { ok: true, replayed: true, event: existing }
        : { ok: false, ruleId: "forward-command-conflict", exitCode: 1 };
    bucket.push(event);
    this.events.set(key(event), bucket);
    this.appended.push(event);
    return { ok: true, replayed: false, event };
  }
}

class InMemoryForwardProjection implements ForwardProjectionPort {
  readonly writes: ForwardEvent[] = [];
  private readonly values = new Map<string, ForwardReduction>();
  private readonly options: { readonly unavailable?: boolean };
  constructor(options: { readonly unavailable?: boolean } = {}) {
    this.options = options;
  }
  isAvailable(): boolean {
    return !this.options.unavailable;
  }
  project(
    subject: ForwardSubject,
    event: ForwardEvent,
    reduction: ForwardReduction,
  ): ForwardProjectionResult {
    if (!this.isAvailable())
      return { ok: false, ruleId: "forward-ledger-unavailable", exitCode: 3 };
    const previous = this.values.get(key(subject));
    if (previous?.eventDigests.includes(event.digest)) return { ok: true, replayed: true };
    this.values.set(key(subject), reduction);
    this.writes.push(event);
    return { ok: true, replayed: false };
  }
  read(
    subject: ForwardSubject,
  ): ForwardReduction | { readonly ok: false; readonly ruleId: string; readonly exitCode: 3 } {
    if (!this.isAvailable())
      return { ok: false, ruleId: "forward-ledger-unavailable", exitCode: 3 };
    return (
      this.values.get(key(subject)) ?? {
        ok: false,
        ruleId: "forward-ledger-unavailable",
        exitCode: 3,
      }
    );
  }
}

import {
  event,
  eventsForState,
  evidenceFor,
  exceptionContext,
  generatedSequence,
  now,
  shrinkInvalidSequence,
  subject,
  terminalEvents,
  verifier,
} from "./fsm-fixtures.ts";

describe("Forward FSM", () => {
  it("U-FSM-001: derives every allowed edge from the single policy table and rejects closed-world gaps", () => {
    expect(FORWARD_STATES.length).toBe(17);
    expect(FORWARD_EVENTS.length).toBe(17);
    const app = createApp();
    const allowed = transitionRequests();
    for (const request of allowed) {
      const result = app.transition(request);
      expect(result.exitCode, request.event).toBe(0);
      expect(result.nextState, request.event).toBeDefined();
    }

    const illegal = app.transition({
      ...request("archive"),
      commandId: "command:archive-illegal",
      event: "archive",
      evidence: evidenceFor("archive"),
    });
    expect(illegal).toMatchObject({ exitCode: 1, ruleId: "forward-transition-illegal" });
    expect((app.ledger as InMemoryForwardLedger).appended).toHaveLength(12);
  });

  it("U-FSM-001: evaluates the complete 17 state by 17 event closed world [ST-FUNC-11 support]", () => {
    const evidencePolicy = new ForwardEvidencePolicy(verifier);
    for (const state of FORWARD_STATES) {
      const workflow = ForwardWorkflow.reconstruct(subject, eventsForState(state), evidencePolicy);
      expect(workflow.ok, state).toBe(true);
      if (!workflow.ok) continue;
      for (const eventName of FORWARD_EVENTS) {
        const verdict = workflow.value.explain(
          {
            event: eventName,
            commandId: `matrix:${state}:${eventName}`,
            exceptionContext: exceptionContext(eventName),
          },
          { evidence: evidenceFor(eventName), now, authorFamily: "codex" },
        );
        expect(verdict.verdict, `${state}:${eventName}`).toBe(
          edgeFor(state, eventName) ? "allow" : "deny",
        );
        if (!edgeFor(state, eventName)) expect(verdict.exitCode).toBe(1);
      }
    }
  });

  it("U-FSM-002: refuses skip, reverse, and terminal commands without changing state [ST-FUNC-11 support]", () => {
    const app = createApp();
    const before = app.status(subject);
    const result = app.transition({
      ...request("begin-implementation"),
      evidence: evidenceFor("begin-implementation"),
    });
    expect(result).toMatchObject({ exitCode: 1, ruleId: "forward-transition-illegal" });
    expect(app.status(subject)).toEqual(before);

    const terminal = reduceForward(terminalEvents());
    expect(terminal).toMatchObject({ ok: true, state: "archived" });
    expect(reduceForward([...terminalEvents(), event("archived", "archive", 13)])).toMatchObject({
      ok: false,
      ruleId: "forward-transition-illegal",
    });
  });

  it("U-FSM-003: specialized implementation admission fails closed and emits no write [ST-FUNC-11]", () => {
    const app = createApp();
    seedTo(app, "pair_frozen");
    const result = app.transition({ ...request("begin-implementation"), evidence: [] });
    expect(result).toMatchObject({ exitCode: 2, ruleId: "forward-red-evidence-missing" });
    expect((app.ledger as InMemoryForwardLedger).appended).toHaveLength(3);
    expect((app.projection as InMemoryForwardProjection).writes).toHaveLength(3);
  });

  it("U-FSM-004: trace-freeze evidence is required before review", () => {
    const app = createApp();
    seedTo(app, "implementation_complete");
    const result = app.transition({ ...request("prepare-review"), evidence: [] });
    expect(result).toMatchObject({ exitCode: 2, ruleId: "forward-trace-freeze-missing" });
    expect(app.status(subject).state).toBe("implementation_complete");
  });

  it("U-FSM-005: accept requires independent review and gate evidence", () => {
    const app = createApp();
    seedTo(app, "reviewed");
    const result = app.transition({ ...request("accept"), evidence: [] });
    expect(result).toMatchObject({ exitCode: 2, ruleId: "forward-accept-evidence-missing" });
    expect(app.status(subject).state).toBe("reviewed");
  });

  it("U-FSM-006: exception context is mandatory and no intent is emitted", () => {
    const app = createApp();
    const result = app.transition({ ...request("block"), evidence: [] });
    expect(result).toMatchObject({ exitCode: 2, ruleId: "forward-exception-context-missing" });
    expect((app.ledger as InMemoryForwardLedger).appended).toHaveLength(0);
    expect(app.externalIntents).toHaveLength(0);
  });

  it("U-FSM-006: missing exception context wins over an illegal from-state", () => {
    const workflow = ForwardWorkflow.reconstruct(
      subject,
      eventsForState("archived"),
      new ForwardEvidencePolicy(verifier),
    );
    expect(workflow.ok).toBe(true);
    if (!workflow.ok) return;
    expect(
      workflow.value.explain(
        { event: "block", commandId: "command:block:archived" },
        { evidence: evidenceFor("block"), now },
      ),
    ).toMatchObject({ exitCode: 2, ruleId: "forward-exception-context-missing" });
  });

  it("U-FSM-007: replay is deterministic and projection is exactly once", () => {
    const app = createApp();
    const first = app.transition({ ...request("plan"), evidence: evidenceFor("plan") });
    const replay = app.transition({ ...request("plan"), evidence: evidenceFor("plan") });
    expect(replay).toMatchObject({
      exitCode: 0,
      verdict: "allow",
      ruleId: "forward-transition-replayed",
      state: "planned",
      nextState: "planned",
      digest: first.digest,
    });
    expect(app.status(subject).digest).toBe(first.digest);
    expect((app.projection as InMemoryForwardProjection).writes).toHaveLength(1);
    expect((app.ledger as InMemoryForwardLedger).appended).toHaveLength(1);
  });

  it("U-FSM-007: replay repairs a missing derived projection without appending a second event", () => {
    const ledger = new InMemoryForwardLedger();
    let failFirstProjection = true;
    let writes = 0;
    let stored: ForwardReduction | null = null;
    const projection: ForwardProjectionPort = {
      isAvailable: () => true,
      project: (_subject, _event, reduction) => {
        if (failFirstProjection) {
          failFirstProjection = false;
          return { ok: false, ruleId: "forward-ledger-unavailable", exitCode: 3 };
        }
        stored = reduction;
        writes += 1;
        return { ok: true, replayed: false };
      },
      read: () => stored ?? { ok: false, ruleId: "forward-ledger-unavailable", exitCode: 3 },
    };
    const app = new ForwardWorkflowApplication({
      ledger,
      projection,
      evidencePolicy: new ForwardEvidencePolicy(verifier),
    });
    const first = app.transition({ ...request("plan"), evidence: evidenceFor("plan") });
    expect(first).toMatchObject({ exitCode: 3, ruleId: "forward-ledger-unavailable" });
    const replay = app.transition({ ...request("plan"), evidence: evidenceFor("plan") });
    expect(replay).toMatchObject({ exitCode: 0, ruleId: "forward-transition-replayed" });
    expect(app.status(subject)).toMatchObject({ exitCode: 0, state: "planned" });
    expect(ledger.appended).toHaveLength(1);
    expect(writes).toBe(1);
  });

  it("U-FSM-008: missing ledger/projection is unavailable and never falls back to frontmatter", () => {
    const app = new ForwardWorkflowApplication({
      ledger: new InMemoryForwardLedger({ unavailable: true }),
      projection: new InMemoryForwardProjection(),
      evidencePolicy: new ForwardEvidencePolicy(verifier),
      frontmatterStatus: "confirmed",
    });
    expect(app.status(subject)).toMatchObject({
      exitCode: 3,
      ruleId: "forward-ledger-unavailable",
    });
    expect(app.explain(subject, { event: "plan", evidence: [] })).toMatchObject({
      exitCode: 3,
      ruleId: "forward-ledger-unavailable",
    });
  });

  it("U-FSM-008: a projection that disagrees with the append-only ledger is unavailable", () => {
    const ledger = new InMemoryForwardLedger();
    const projection: ForwardProjectionPort = {
      isAvailable: () => true,
      project: () => ({ ok: true, replayed: false }),
      read: () => {
        const reduced = reduceForward(ledger.appended);
        if (!reduced.ok) return reduced;
        return { ...reduced, state: "proposed" as const };
      },
    };
    const app = new ForwardWorkflowApplication({
      ledger,
      projection,
      evidencePolicy: new ForwardEvidencePolicy(verifier),
    });
    expect(app.transition({ ...request("plan"), evidence: evidenceFor("plan") })).toMatchObject({
      exitCode: 3,
      ruleId: "forward-ledger-unavailable",
    });
    expect(ledger.appended).toHaveLength(0);
    expect(app.status(subject)).toMatchObject({
      exitCode: 3,
      ruleId: "forward-ledger-unavailable",
    });
  });

  it("U-FSM-008: explain rejects a projection mismatch without mutating either store", () => {
    const ledger = new InMemoryForwardLedger();
    const planEvent = event("planned", "plan", 1, "proposed");
    expect(ledger.append(planEvent).ok).toBe(true);
    const projection = new InMemoryForwardProjection();
    const reduced = reduceForward([planEvent]);
    expect(reduced.ok).toBe(true);
    if (!reduced.ok) return;
    projection.project(subject, planEvent, { ...reduced, state: "proposed" });
    const app = new ForwardWorkflowApplication({
      ledger,
      projection,
      evidencePolicy: new ForwardEvidencePolicy(verifier),
    });
    expect(
      app.explain(subject, {
        event: "prepare-pair-freeze",
        evidence: evidenceFor("prepare-pair-freeze"),
        now,
      }),
    ).toMatchObject({ exitCode: 3, ruleId: "forward-ledger-unavailable" });
    expect(ledger.appended).toHaveLength(1);
    expect(projection.writes).toHaveLength(1);
  });

  it("U-FSM-008: a valid explain query returns exit 0 even when policy denies the transition", () => {
    const app = createApp();
    expect(app.transition({ ...request("plan"), evidence: evidenceFor("plan") }).exitCode).toBe(0);
    expect(app.explain(subject, { event: "prepare-pair-freeze", evidence: [], now })).toMatchObject(
      {
        exitCode: 0,
        verdict: "explain",
        ruleId: "forward-evidence-missing",
        state: "planned",
      },
    );
  });

  it("U-FSM-009: generic evidence uses one typed rule and expired evidence is not eligible", () => {
    const app = createApp();
    seedTo(app, "pair_frozen");
    const expired = evidenceFor("freeze-red", "2026-08-19T11:59:59.999Z");
    const result = app.transition({ ...request("freeze-red"), evidence: expired });
    expect(result).toMatchObject({ exitCode: 2, ruleId: "forward-evidence-missing" });
    expect(result.evidence.rejected).toHaveLength(1);
    expect((app.ledger as InMemoryForwardLedger).appended).toHaveLength(3);
  });

  it("U-FSM-009: every normal lifecycle event maps missing evidence to its frozen rule", () => {
    for (const spec of TRANSITION_POLICY.slice(0, 12)) {
      const workflow = ForwardWorkflow.reconstruct(
        subject,
        eventsForState(spec.from[0]),
        new ForwardEvidencePolicy(verifier),
      );
      expect(workflow.ok, spec.event).toBe(true);
      if (!workflow.ok) continue;
      expect(
        workflow.value.explain({ event: spec.event }, { evidence: [], now }),
        spec.event,
      ).toMatchObject({ exitCode: 2, ruleId: spec.missingRule });
    }
  });

  it("U-FSM-009: targeted test evidence has at-least-one rather than exactly-one cardinality", () => {
    const app = createApp();
    seedTo(app, "implementing");
    const evidence = [
      ...evidenceFor("complete-implementation"),
      ...evidenceFor("complete-implementation", now, ":second").filter(
        (record) => record.evidenceKind === "targeted-test-run",
      ),
    ];
    expect(app.transition({ ...request("complete-implementation"), evidence })).toMatchObject({
      exitCode: 0,
      nextState: "implementation_complete",
    });
  });

  it("U-FSM-008: public CLI emits the shared JSON envelope when the ledger is unavailable", async () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const previousExitCode = process.exitCode;
    process.exitCode = 0;
    try {
      const program = new Command().exitOverride();
      registerForwardWorkflowCommands(program);
      await program.parseAsync([
        "node",
        "ut-tdd",
        "workflow",
        "status",
        "--issue",
        "344",
        "--revision",
        String(subject.subjectRevision),
        "--source-commit",
        subject.sourceCommit,
      ]);
      const envelope = JSON.parse(String(stdout.mock.calls[0]?.[0] ?? ""));
      expect(envelope).toMatchObject({
        schemaVersion: "forward-cli/v1",
        command: "status",
        state: null,
        verdict: "deny",
        ruleId: "forward-ledger-unavailable",
        exitCode: 3,
      });
      expect(envelope.digest).toBe(`sha256:${"0".repeat(64)}`);
      expect([process.exitCode, envelope.subjectId]).toEqual([3, "344"]);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      process.exitCode = previousExitCode;
    }
  });

  it("P-FSM-001: generated sequences never reach an undeclared state and sequence faults fail closed", () => {
    for (let seed = 0; seed < 10_000; seed += 1) {
      const events = generatedSequence(seed);
      expect(events.length).toBe(seed % 65);
      const result = reduceForward(events);
      if (result.ok) expect(FORWARD_STATES).toContain(result.state);
      else {
        expect(result.exitCode).toBe(1);
        const shrunk = shrinkInvalidSequence(events);
        expect(shrinkInvalidSequence(events)).toEqual(shrunk);
        expect(reduceForward(shrunk).ok).toBe(false);
      }
    }
    expect(reduceForward([event("planned", "plan", 2)])).toMatchObject({
      ok: false,
      ruleId: "forward-sequence-invalid",
    });
  });
});

function createApp() {
  return new ForwardWorkflowApplication({
    ledger: new InMemoryForwardLedger(),
    projection: new InMemoryForwardProjection(),
    evidencePolicy: new ForwardEvidencePolicy(verifier),
  });
}

function request(eventName: ForwardEventName): ForwardTransitionRequest {
  return {
    ...subject,
    event: eventName,
    commandId: `command:${eventName}`,
    evidence: [],
    now,
    authorFamily: "codex",
  };
}

function transitionRequests(): ForwardTransitionRequest[] {
  const path: ForwardEventName[] = [
    "plan",
    "prepare-pair-freeze",
    "freeze-pair",
    "freeze-red",
    "begin-implementation",
    "complete-implementation",
    "prepare-trace-freeze",
    "freeze-trace",
    "prepare-review",
    "submit-review",
    "accept",
    "archive",
  ];
  return path.map((eventName) => ({ ...request(eventName), evidence: evidenceFor(eventName) }));
}

function seedTo(app: ForwardWorkflowApplication, target: ForwardState): void {
  const path: ForwardEventName[] = [
    "plan",
    "prepare-pair-freeze",
    "freeze-pair",
    "freeze-red",
    "begin-implementation",
    "complete-implementation",
    "prepare-trace-freeze",
    "freeze-trace",
    "prepare-review",
    "submit-review",
  ];
  for (const eventName of path) {
    const result = app.transition({ ...request(eventName), evidence: evidenceFor(eventName) });
    if (result.nextState === target) return;
  }
  if (target === "reviewed") return;
  throw new Error(`fixture did not reach ${target}`);
}
