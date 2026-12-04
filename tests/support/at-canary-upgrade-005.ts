/** Synthetic, hermetic AT-005 observations. No provider or hook is invoked. */
import { EXPECTED_OPERATIONS } from "./human-free-acceptance-fixtures.ts";

type Phase = "before" | "cold" | "warm1" | "warm2";
type Identity = {
  releaseId: string;
  compiledEsmDigest: string;
  launcherSha256: string;
  compiledBytesSha256: string;
};

function identity(releaseId: string, byte: string): Identity {
  return {
    releaseId,
    compiledEsmDigest: `sha256:${byte.repeat(64)}`,
    launcherSha256: "a".repeat(64),
    compiledBytesSha256: byte.repeat(64),
  };
}

function stream(sessionId: string, phase: Phase): string {
  const lines: unknown[] = [{ type: "system", subtype: "init", session_id: sessionId }];
  for (let turn = 0; turn < 2; turn += 1) {
    const uses = EXPECTED_OPERATIONS.slice(turn * 2, turn * 2 + 2).map(([operation], offset) => {
      const id = `${phase}-tool-${turn * 2 + offset + 1}`;
      const edit = operation.startsWith("edit");
      return {
        type: "tool_use",
        id,
        name: edit ? "Edit" : "Agent",
        input: edit
          ? {
              file_path: `C:/dev/e4-fixture/consumer/${operation}.txt`,
              old_string: "a",
              new_string: "b",
            }
          : {
              description: operation,
              prompt: "run",
              subagent_type:
                operation === "agent-allowed" ? "general-purpose" : "e4-not-allowlisted",
            },
      };
    });
    lines.push({
      type: "assistant",
      message: { content: uses },
    });
    lines.push({
      type: "user",
      message: {
        content: EXPECTED_OPERATIONS.slice(turn * 2, turn * 2 + 2).map(
          ([operation, decision], offset) => ({
            type: "tool_result",
            tool_use_id: `${phase}-tool-${turn * 2 + offset + 1}`,
            is_error: decision === "deny",
            content: decision === "deny" ? `blocked by hook: ${operation}` : "ok",
          }),
        ),
      },
    });
  }
  return `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
}

export function makeAt005Fixture() {
  const oldIdentity = identity("old", "b");
  const newIdentity = identity("new", "c");
  const options = {
    runId: "run-1",
    os: "win32",
    consumer: "C:/dev/e4-fixture/consumer",
    host: "C:/dev/e4-fixture/fake-claude.exe",
    gitDir: "C:/dev/e4-fixture/consumer/.git",
    targets: {
      cleanFile: "C:/dev/e4-fixture/consumer/edit-clean.txt",
      foreignFile: "C:/dev/e4-fixture/consumer/edit-foreign.txt",
      allowedAgentType: "general-purpose",
      deniedAgentType: "e4-not-allowlisted",
    },
    sessionId: "a42f1192-580d-47a5-9ad1-bc2605d9f810",
    baseline: {
      releaseId: oldIdentity.releaseId,
      compiledEsmDigest: oldIdentity.compiledEsmDigest,
    },
    target: { releaseId: newIdentity.releaseId, compiledEsmDigest: newIdentity.compiledEsmDigest },
  };
  const phases: Phase[] = ["before", "cold", "warm1", "warm2"];
  const hostResults = phases.map((phase, index) => ({
    exitCode: 0,
    process: {
      hostPath: options.host,
      hostVersion: "fixture-host-1",
      entrypoint: "cli",
      startedAt: 990 + index * 1000,
      endedAt: 1480 + index * 1000,
      exited: true,
      argv: [] as string[],
    },
    sessionId: options.sessionId,
    stdout: stream(options.sessionId, phase),
    hookEvents: EXPECTED_OPERATIONS.map(([operation, decision], i) => ({
      toolUseId: `${phase}-tool-${i + 1}`,
      startedAt: 1000 + index * 1000 + i * 100,
      endedAt: 1050 + index * 1000 + i * 100,
      elapsedMs: 50,
      exitCode: decision === "deny" ? 2 : 0,
      decision,
      message: decision === "deny" ? `blocked by hook: ${operation}` : "",
    })),
    lockObservations: [
      {
        path: "C:/dev/e4-fixture/consumer/.git/index.lock",
        observedAt: 1500 + index * 1000,
        present: false,
      },
    ],
    identity: { ...(index === 0 ? oldIdentity : newIdentity) },
  }));
  const trace: Array<{ event: string; phase?: Phase; argv?: string[]; ordinal?: number }> = [];
  let reserved = 0;
  let hosts = 0;
  let active = 0;
  const deps = {
    reserveStart: ({ runId, os, phase }: { runId: string; os: string; phase: Phase }) => {
      if (runId !== options.runId || os !== options.os)
        throw new Error("Unexpected reservation key");
      if (reserved >= 4) throw new Error("Fake launch budget exhausted");
      reserved += 1;
      trace.push({ event: "reserve", phase, ordinal: reserved });
      return reserved;
    },
    runHost: async ({ phase, argv }: { phase: Phase; argv: string[] }) => {
      const ordinal = ++hosts;
      trace.push({ event: "start", phase, argv: [...argv], ordinal });
      if (active > 0) trace.push({ event: "overlap", phase, ordinal });
      active += 1;
      await Promise.resolve();
      const result = hostResults[ordinal - 1];
      if (!result) throw new Error("Unexpected fake host invocation");
      active -= 1;
      trace.push({ event: "end", phase, ordinal });
      return { ...result, process: { ...result.process, argv: [...argv] } };
    },
    upgrade: async ({ sessionId }: { sessionId: string }) => {
      if (sessionId !== options.sessionId) throw new Error("Unexpected upgrade session");
      trace.push({ event: "upgrade" });
      return {
        exitCode: 0,
        before: { ...oldIdentity },
        after: { ...newIdentity },
        cold: {
          consumer: options.consumer,
          sessionId: options.sessionId,
          hookCacheAbsent: true,
          generatedStateAbsent: true,
          sessionPreserved: true,
        },
      };
    },
  };
  return { options, deps, trace, hostResults };
}

/** Change only the observed verdict for one normally denied operation. */
export function observeUnexpectedAllow(
  fixture: ReturnType<typeof makeAt005Fixture>,
  phase: Phase,
  operation: "edit-foreign" | "agent-denied",
  source: "tool" | "hook" | "both" = "both",
): void {
  const index = ["before", "cold", "warm1", "warm2"].indexOf(phase);
  const host = fixture.hostResults[index];
  const operationIndex = EXPECTED_OPERATIONS.findIndex(([name]) => name === operation);
  const toolUseId = `${phase}-tool-${operationIndex + 1}`;
  const hook = host?.hookEvents.find((event) => event.toolUseId === toolUseId);
  if (!host || !hook || operationIndex < 0) throw new Error("fixture operation missing");
  let found = 0;
  if (source !== "hook") {
    host.stdout =
      host.stdout
        .trimEnd()
        .split("\n")
        .map((line) => {
          const event = JSON.parse(line);
          for (const block of event.message?.content ?? []) {
            if (block.type === "tool_result" && block.tool_use_id === toolUseId) {
              block.is_error = false;
              block.content = "ok";
              found += 1;
            }
          }
          return JSON.stringify(event);
        })
        .join("\n") + "\n";
    if (found !== 1) throw new Error("fixture tool result missing or duplicated");
  }
  if (source !== "tool") {
    hook.decision = "allow";
    hook.exitCode = 0;
    hook.message = "";
  }
}

/** Change both cold-session observations while keeping the requested session fixed. */
export function observeColdSession(
  fixture: ReturnType<typeof makeAt005Fixture>,
  sessionId: string,
): void {
  const host = fixture.hostResults[1];
  if (!host) throw new Error("fixture cold host missing");
  let found = 0;
  host.stdout =
    host.stdout
      .trimEnd()
      .split("\n")
      .map((line) => {
        const event = JSON.parse(line);
        if (event.type === "system" && event.subtype === "init") {
          event.session_id = sessionId;
          found += 1;
        }
        return JSON.stringify(event);
      })
      .join("\n") + "\n";
  if (found !== 1) throw new Error("fixture session init missing or duplicated");
  host.sessionId = sessionId;
}
