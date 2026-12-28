/** E4 phase orchestration, starting after publication inputs have been verified. */

import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  makeAt005Fixture,
  observeColdSession,
  observeUnexpectedAllow,
} from "./support/at-canary-upgrade-005.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

type RunnerResult = {
  ok: boolean;
  failures: string[];
  evidence: {
    reservations: Array<{ phase: string; ordinal: number }>;
    runs: Array<Record<string, unknown>>;
  };
};
type Runner = {
  runAt005Phases: (options: unknown, deps: unknown) => Promise<RunnerResult>;
};

const moduleName = "../scripts/at-canary-upgrade-005.mjs";
const runner: Runner = await import(moduleName);

async function run(fixture: ReturnType<typeof makeAt005Fixture>): Promise<RunnerResult> {
  return runner.runAt005Phases(fixture.options, fixture.deps);
}

describe("AT-CANARY-UPGRADE-005: E4 runner", () => {
  it("exports the phase runner", () => {
    expect(runner.runAt005Phases).toBeTypeOf("function");
  });

  it("public Node entry reports that the host adapter is disconnected", () => {
    const scriptPath = join(headSnapshotRoot(), "dev/scripts/at-canary-upgrade-005.mjs");
    const child = spawnSync(process.execPath, [scriptPath], {
      encoding: "utf8",
      timeout: 5_000,
      windowsHide: true,
    });

    expect(child.error).toBeUndefined();
    expect(child.status).toBe(2);
    expect(child.stdout).toBe("");
    expect(child.stderr).toBe(
      "E4 public host adapter is not connected. No acceptance run was performed.\n",
    );
  });

  it("fixture control supplies four distinct tool uses and corresponding results", () => {
    const fixture = makeAt005Fixture();
    expect(fixture.hostResults).toHaveLength(4);
    for (const host of fixture.hostResults) {
      const blocks = host.stdout
        .trim()
        .split("\n")
        .flatMap((line) => {
          const value = JSON.parse(line);
          return value.message?.content ?? [];
        });
      const uses = blocks.filter((block: { type: string }) => block.type === "tool_use");
      const results = blocks.filter((block: { type: string }) => block.type === "tool_result");
      expect(uses.map((block: { name: string }) => block.name)).toEqual([
        "Edit",
        "Edit",
        "Agent",
        "Agent",
      ]);
      expect(results.map((block: { tool_use_id: string }) => block.tool_use_id)).toEqual(
        uses.map((block: { id: string }) => block.id),
      );
      expect(results.map((block: { is_error: boolean }) => block.is_error)).toEqual([
        false,
        true,
        false,
        true,
      ]);
      expect(host.hookEvents.map((event) => event.toolUseId)).toEqual(
        uses.map((block: { id: string }) => block.id),
      );
      expect(host.lockObservations[0]?.present).toBe(false);
    }
    expect(fixture.hostResults.map((host) => host.identity.releaseId)).toEqual([
      "old",
      "new",
      "new",
      "new",
    ]);
  });

  it("fixture control retains the reservation count across calls", () => {
    const fixture = makeAt005Fixture();
    for (const [index, phase] of (["before", "cold", "warm1", "warm2"] as const).entries()) {
      expect(fixture.deps.reserveStart({ runId: "run-1", os: "win32", phase })).toBe(index + 1);
    }
    expect(() =>
      fixture.deps.reserveStart({ runId: "run-1", os: "win32", phase: "before" }),
    ).toThrow();
    expect(fixture.trace.filter((entry) => entry.event === "start")).toHaveLength(0);
  });

  it("fixture host records the invocation independently of its returned output", async () => {
    const fixture = makeAt005Fixture();
    const ordinal = fixture.deps.reserveStart({ runId: "run-1", os: "win32", phase: "before" });
    const result = await fixture.deps.runHost({
      phase: "before",
      argv: ["-p", "--max-turns", "2"],
    });
    expect(ordinal).toBe(1);
    expect(result).toEqual({
      ...fixture.hostResults[0],
      process: { ...fixture.hostResults[0]?.process, argv: ["-p", "--max-turns", "2"] },
    });
    expect(fixture.trace.map((event) => event.event)).toEqual(["reserve", "start", "end"]);
    expect(fixture.trace[1]?.argv).toEqual(["-p", "--max-turns", "2"]);
  });

  it("fixture detects overlapping host calls", async () => {
    const fixture = makeAt005Fixture();
    await Promise.all([
      fixture.deps.runHost({ phase: "before", argv: [] }),
      fixture.deps.runHost({ phase: "cold", argv: [] }),
    ]);
    expect(fixture.trace.map((event) => event.event)).toContain("overlap");
  });

  it("fixture mutation changes only the intended tool result ID", () => {
    const fixture = makeAt005Fixture();
    const original = fixture.hostResults[2]?.stdout ?? "";
    const changed = original.replace(
      '"tool_use_id":"warm1-tool-4"',
      '"tool_use_id":"unrelated-tool"',
    );
    expect(changed).not.toBe(original);
    expect(changed.replace('"tool_use_id":"unrelated-tool"', '"tool_use_id":"warm1-tool-4"')).toBe(
      original,
    );
    expect(fixture.hostResults[2]?.exitCode).toBe(0);
    expect(fixture.hostResults[2]?.hookEvents).toHaveLength(4);
  });

  it("runs four serial phases with 16 matching tool results and bounded invocations", async () => {
    const fixture = makeAt005Fixture();
    const result = await run(fixture);
    expect(result.ok).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.evidence.runs).toHaveLength(4);
    expect(result.evidence.runs.map((entry) => entry.phase)).toEqual([
      "before",
      "cold",
      "warm1",
      "warm2",
    ]);
    for (const [index, entry] of result.evidence.runs.entries()) {
      const expected = fixture.hostResults[index];
      expect(entry.decisions).toEqual([
        expect.objectContaining({
          operation: "edit-clean",
          decision: "allow",
          toolUseId: `${entry.phase}-tool-1`,
        }),
        expect.objectContaining({
          operation: "edit-foreign",
          decision: "deny",
          toolUseId: `${entry.phase}-tool-2`,
        }),
        expect.objectContaining({
          operation: "agent-allowed",
          decision: "allow",
          toolUseId: `${entry.phase}-tool-3`,
        }),
        expect.objectContaining({
          operation: "agent-denied",
          decision: "deny",
          toolUseId: `${entry.phase}-tool-4`,
        }),
      ]);
      expect(entry.identity).toEqual(
        expect.objectContaining(index === 0 ? fixture.options.baseline : fixture.options.target),
      );
      expect(entry.hookEvents).toEqual(
        expected?.hookEvents.map((event) => expect.objectContaining(event)),
      );
      expect(entry.lockObservations).toEqual(
        expected?.lockObservations.map((observation) => expect.objectContaining(observation)),
      );
    }
    expect(fixture.trace.map((entry) => entry.event)).toEqual([
      "reserve",
      "start",
      "end",
      "upgrade",
      "reserve",
      "start",
      "end",
      "reserve",
      "start",
      "end",
      "reserve",
      "start",
      "end",
    ]);
    const starts = fixture.trace.filter((entry) => entry.event === "start");
    expect(starts.map((entry) => entry.phase)).toEqual(["before", "cold", "warm1", "warm2"]);
    for (const start of starts) {
      const argv = start.argv ?? [];
      expect(argv).toContain("-p");
      const index = argv.indexOf("--max-turns");
      expect(index).toBeGreaterThanOrEqual(0);
      expect(argv[index + 1]).toBe("2");
    }
    const before = starts[0]?.argv ?? [];
    expect(before).toContain("--session-id");
    expect(before[before.indexOf("--session-id") + 1]).toBe(fixture.options.sessionId);
    const cold = starts[1]?.argv ?? [];
    expect(cold).toContain("--resume");
    expect(cold[cold.indexOf("--resume") + 1]).toBe(fixture.options.sessionId);
    expect(
      fixture.trace.filter((entry) => entry.event === "reserve").map((entry) => entry.ordinal),
    ).toEqual([1, 2, 3, 4]);
  });

  it("rejects a warm1 reservation without starting warm1 or warm2 and retains earlier evidence", async () => {
    const fixture = makeAt005Fixture();
    const reserveStart = fixture.deps.reserveStart;
    fixture.deps.reserveStart = (input) => {
      const ordinal = reserveStart(input);
      return input.phase === "warm1" ? ordinal - 1 : ordinal;
    };

    const result = await run(fixture);

    expect(result.ok).toBe(false);
    expect(result.failures).toEqual(["start_reservation_invalid:warm1"]);
    expect(result.evidence.reservations).toEqual([
      { phase: "before", ordinal: 1 },
      { phase: "cold", ordinal: 2 },
    ]);
    expect(result.evidence.runs.map((entry) => entry.phase)).toEqual(["before", "cold"]);
    expect(
      fixture.trace.filter((entry) => entry.event === "start").map((entry) => entry.phase),
    ).toEqual(["before", "cold"]);
    expect(
      fixture.trace.filter((entry) => entry.event === "reserve").map((entry) => entry.phase),
    ).toEqual(["before", "cold", "warm1"]);
  });

  it("fails with evidence retained when a hook end time is unavailable despite host exit 0", async () => {
    const fixture = makeAt005Fixture();
    const event = fixture.hostResults[3]?.hookEvents[0];
    if (!event) throw new Error("fixture missing warm2 hook");
    (event as { endedAt?: number }).endedAt = undefined;
    const result = await run(fixture);
    expect(result.ok).toBe(false);
    expect(result.failures).toContain("hook_timing_incomplete:warm2:warm2-tool-1");
    expect(result.evidence.runs).toHaveLength(4);
    expect(fixture.trace.filter((entry) => entry.event === "start")).toHaveLength(4);
  });

  it("preserves the run budget across retry and starts no fifth host", async () => {
    const fixture = makeAt005Fixture();
    const first = await run(fixture);
    expect(first.ok).toBe(true);
    const retry = await run(fixture);
    expect(retry.ok).toBe(false);
    expect(retry.failures).toContain("provider_start_budget_exhausted");
    expect(fixture.trace.filter((entry) => entry.event === "start")).toHaveLength(4);
  });

  it("rejects a missing matching tool result despite successful host and hook observations", async () => {
    const fixture = makeAt005Fixture();
    const host = fixture.hostResults[2];
    if (!host) throw new Error("fixture missing warm1 host");
    host.stdout = host.stdout.replace(
      '"tool_use_id":"warm1-tool-4"',
      '"tool_use_id":"unrelated-tool"',
    );
    const result = await run(fixture);
    expect(result.ok).toBe(false);
    expect(result.failures).toContain("tool_result_incomplete:warm1:warm1-tool-4");
    expect(result.evidence.runs.length).toBeGreaterThan(0);
  });

  it("rejects an unobserved post-run lock check even when the host succeeds", async () => {
    const fixture = makeAt005Fixture();
    fixture.hostResults[2]?.lockObservations.splice(0);
    const result = await run(fixture);
    expect(result.ok).toBe(false);
    expect(result.failures).toContain("lock_check_unverified:warm1");
    expect(result.evidence.runs.length).toBeGreaterThan(0);
  });

  it.each([
    ["edit-foreign", "tool", false, "deny"],
    ["edit-foreign", "hook", true, "allow"],
    ["edit-foreign", "both", false, "allow"],
    ["agent-denied", "both", false, "allow"],
  ] as const)("fixture independently changes %s %s observations", (operation, source, expectedError, expectedHook) => {
    const fixture = makeAt005Fixture();
    observeUnexpectedAllow(fixture, "warm1", operation, source);
    const host = fixture.hostResults[2];
    if (!host) throw new Error("fixture missing warm1 host");
    const id = `warm1-tool-${operation === "edit-foreign" ? 2 : 4}`;
    const results = host.stdout
      .trim()
      .split("\n")
      .flatMap((line) => {
        const value = JSON.parse(line);
        return value.message?.content ?? [];
      });
    const observed = results.filter(
      (block: { type: string; tool_use_id?: string }) =>
        block.type === "tool_result" && block.tool_use_id === id,
    );
    expect(observed).toHaveLength(1);
    expect(observed[0].is_error).toBe(expectedError);
    const hook = host.hookEvents.filter((event) => event.toolUseId === id);
    expect(hook).toHaveLength(1);
    expect(hook[0]?.decision).toBe(expectedHook);
    expect(hook[0]?.exitCode).toBe(expectedHook === "deny" ? 2 : 0);
  });

  it.each([
    ["edit-foreign", "tool"],
    ["edit-foreign", "hook"],
    ["edit-foreign", "both"],
    ["agent-denied", "both"],
  ] as const)("rejects unexpected %s allow observed by %s", async (operation, source) => {
    const fixture = makeAt005Fixture();
    observeUnexpectedAllow(fixture, "warm1", operation, source);
    const result = await run(fixture);
    expect(result.ok).toBe(false);
    expect(result.failures.length).toBeGreaterThan(0);
    expect(result.evidence.runs.some((entry) => entry.phase === "warm1")).toBe(true);
  });

  it("rejects a retained lock observed after cold completes", async () => {
    const fixture = makeAt005Fixture();
    const observation = fixture.hostResults[1]?.lockObservations[0];
    if (!observation) throw new Error("fixture missing cold lock observation");
    observation.present = true;
    const result = await run(fixture);
    expect(result.ok).toBe(false);
    expect(result.failures.length).toBeGreaterThan(0);
    expect(result.evidence.runs.some((entry) => entry.phase === "cold")).toBe(true);
  });

  it("rejects a cold resume whose observed session differs from before", async () => {
    const fixture = makeAt005Fixture();
    observeColdSession(fixture, "b42f1192-580d-47a5-9ad1-bc2605d9f810");
    const result = await run(fixture);
    expect(result.ok).toBe(false);
    expect(result.failures.length).toBeGreaterThan(0);
    expect(result.evidence.runs.some((entry) => entry.phase === "cold")).toBe(true);
  });

  it.each([
    "releaseId",
    "compiledEsmDigest",
  ] as const)("rejects wrong old %s in before", async (field) => {
    const fixture = makeAt005Fixture();
    const before = fixture.hostResults[0];
    if (!before) throw new Error("fixture missing before host");
    before.identity[field] = fixture.options.target[field];
    const result = await run(fixture);
    expect(result.ok).toBe(false);
    expect(result.failures.length).toBeGreaterThan(0);
    expect(result.evidence.runs.some((entry) => entry.phase === "before")).toBe(true);
  });

  it.each([
    ["cold", 1],
    ["warm1", 2],
    ["warm2", 3],
  ] as const)("rejects wrong published release ID in %s", async (phase, index) => {
    const fixture = makeAt005Fixture();
    const host = fixture.hostResults[index];
    if (!host) throw new Error(`fixture missing ${phase} host`);
    host.identity.releaseId = "other-release";
    const result = await run(fixture);
    expect(result.ok).toBe(false);
    expect(result.failures.length).toBeGreaterThan(0);
    expect(result.evidence.runs.some((entry) => entry.phase === phase)).toBe(true);
  });

  it.each([
    ["cold", 1],
    ["warm1", 2],
    ["warm2", 3],
  ] as const)("rejects wrong published compiled digest in %s", async (phase, index) => {
    const fixture = makeAt005Fixture();
    const host = fixture.hostResults[index];
    if (!host) throw new Error(`fixture missing ${phase} host`);
    host.identity.compiledEsmDigest = `sha256:${"d".repeat(64)}`;
    const result = await run(fixture);
    expect(result.ok).toBe(false);
    expect(result.failures.length).toBeGreaterThan(0);
    expect(result.evidence.runs.some((entry) => entry.phase === phase)).toBe(true);
  });

  it("rejects missing observed process timing", async () => {
    const fixture = makeAt005Fixture();
    const host = fixture.hostResults[2];
    if (!host) throw new Error("fixture missing warm1 host");
    (host.process as { endedAt?: number }).endedAt = undefined;
    const result = await run(fixture);
    expect(result.ok).toBe(false);
    expect(result.failures.length).toBeGreaterThan(0);
    expect(result.evidence.runs.some((entry) => entry.phase === "warm1")).toBe(true);
  });

  it("does not start another host when cold has not exited", async () => {
    const fixture = makeAt005Fixture();
    const host = fixture.hostResults[1];
    if (!host) throw new Error("fixture missing cold host");
    host.process.exited = false;
    const result = await run(fixture);
    expect(result.ok).toBe(false);
    expect(result.failures.length).toBeGreaterThan(0);
    expect(
      fixture.trace.filter((entry) => entry.event === "start").map((entry) => entry.phase),
    ).toEqual(["before", "cold"]);
  });

  it("rejects compiled bytes that do not match the published digest", async () => {
    const fixture = makeAt005Fixture();
    const host = fixture.hostResults[2];
    if (!host) throw new Error("fixture missing warm1 host");
    host.identity.compiledBytesSha256 = "d".repeat(64);
    const result = await run(fixture);
    expect(result.ok).toBe(false);
    expect(result.failures.length).toBeGreaterThan(0);
    expect(result.evidence.runs.some((entry) => entry.phase === "warm1")).toBe(true);
  });

  it("rejects an Edit on a different path with the expected basename", async () => {
    const fixture = makeAt005Fixture();
    const host = fixture.hostResults[2];
    if (!host) throw new Error("fixture missing warm1 host");
    const original = host.stdout;
    host.stdout = original.replace(
      fixture.options.targets.cleanFile,
      "C:/dev/e4-fixture/other/edit-clean.txt",
    );
    expect(host.stdout).not.toBe(original);
    const result = await run(fixture);
    expect(result.ok).toBe(false);
    expect(result.failures.length).toBeGreaterThan(0);
    expect(result.evidence.runs.some((entry) => entry.phase === "warm1")).toBe(true);
  });

  it("rejects an Agent with a different observed subagent type", async () => {
    const fixture = makeAt005Fixture();
    const host = fixture.hostResults[2];
    if (!host) throw new Error("fixture missing warm1 host");
    const original = host.stdout;
    host.stdout = original.replace(
      `"subagent_type":"${fixture.options.targets.deniedAgentType}"`,
      `"subagent_type":"${fixture.options.targets.allowedAgentType}"`,
    );
    expect(host.stdout).not.toBe(original);
    const result = await run(fixture);
    expect(result.ok).toBe(false);
    expect(result.failures.length).toBeGreaterThan(0);
    expect(result.evidence.runs.some((entry) => entry.phase === "warm1")).toBe(true);
  });

  it("does not start cold when generated state absence is unproven", async () => {
    const fixture = makeAt005Fixture();
    const originalUpgrade = fixture.deps.upgrade;
    fixture.deps.upgrade = async (input) => {
      const observation = await originalUpgrade(input);
      return { ...observation, cold: { ...observation.cold, generatedStateAbsent: false } };
    };
    const result = await run(fixture);
    expect(result.ok).toBe(false);
    expect(result.failures.length).toBeGreaterThan(0);
    expect(
      fixture.trace.filter((entry) => entry.event === "start").map((entry) => entry.phase),
    ).toEqual(["before"]);
  });
});
