/**
 * Isolated source-shim fixtures only; no provider or physical host is exercised.
 * HFACC-019 opt-in clock/timer deltas and HFACC-023 published-build/physical-host E4 remain unverified.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertE4Receipt,
  createE4Observation,
  disposeE4Observation,
  guardTraceNodeOptions,
  guardTracePreloadPath,
  readE4MutationTrace,
  readE4Receipts,
} from "./support/e4-guard-observation.ts";
import { gitTextTrimmed } from "./support/git.ts";
import { gitFixture, workGuardEntrypoints } from "./support/runtime-hook-git-fixture.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

const headRoot = headSnapshotRoot();
function executionSnapshotRoot(): string {
  const root = process.env.UT_TDD_TEST_EXECUTION_ROOT;
  if (!root) throw new Error("dependency-equipped execution snapshot is required");
  return root;
}
const executionRoot = executionSnapshotRoot();

const cases = [
  {
    guard: "work-guard",
    decision: "allow",
    code: 0,
    tool: "Edit",
    input: { file_path: "clean.txt" },
  },
  {
    guard: "work-guard",
    decision: "deny",
    code: 2,
    tool: "Edit",
    input: { file_path: "foreign.txt" },
  },
  { guard: "agent-guard", decision: "allow", code: 0, tool: "Agent", input: { model: "sonnet" } },
  { guard: "agent-guard", decision: "deny", code: 2, tool: "Agent", input: {} },
] as const;
type Case = (typeof cases)[number];
type Output = { status: number | null; stdout: string; stderr: string };

describe("E4 real source guards", () => {
  let box: ReturnType<typeof gitFixture>;
  const observations: ReturnType<typeof createE4Observation>[] = [];
  const controls = new Map<string, Output>();
  const optIn = new Map<
    string,
    {
      output: Output;
      records: unknown[];
      startedAt: number;
      endedAt: number;
      reservation: ReturnType<typeof createE4Observation>["reservation"];
    }
  >();
  const args = (guard: Case["guard"]) =>
    guard === "work-guard"
      ? workGuardEntrypoints["source hook"]
      : [join(executionRoot, ".claude", "hooks", "agent-guard.ts")];
  function invoke(item: Case, extra: Record<string, string> = {}): Output {
    const result = spawnSync(process.execPath, args(item.guard), {
      cwd: box.repo,
      env: { ...box.env, UT_TDD_ALLOW_RAW_AGENT: "", ...extra },
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        session_id: "e4-source-fixture",
        tool_use_id: `${item.guard}-${item.decision}`,
        tool_name: item.tool,
        tool_input: { ...item.input, prompt: "e4-private-payload-7c3c" },
      }),
      encoding: "utf8",
      timeout: 60000,
      windowsHide: true,
    });
    if (result.error || result.signal || result.status === null)
      throw new Error(
        `guard setup failed: ${result.error?.message ?? result.signal}; stderr=${result.stderr}`,
      );
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }
  function tracing(root: string) {
    const log = join(root, "fs-trace.jsonl");
    const preload = guardTracePreloadPath();
    return { log, env: { NODE_OPTIONS: guardTraceNodeOptions(preload), UT_E4_FS_TRACE: log } };
  }
  type FsTraceEvent = { op: string; paths: string[] };
  function traceEvents(log: string): FsTraceEvent[] {
    return readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as FsTraceEvent);
  }
  function mutations(log: string) {
    return readE4MutationTrace(log);
  }
  function expectNoWrites(log: string, root: string) {
    const entries = traceEvents(log);
    expect(entries.some((entry) => entry.op === "preload")).toBe(true);
    const inside = (path: string) => {
      const rel = relative(root, path);
      return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    };
    expect(entries.flatMap((entry) => entry.paths).filter(inside)).toEqual([]);
  }
  function expectNoMutations(log: string) {
    expect(mutations(log)).toEqual([]);
  }
  const key = (item: Case) => `${item.guard}-${item.decision}`;
  beforeAll(() => {
    expect(gitTextTrimmed(executionRoot, ["rev-parse", "HEAD"])).toBe(
      gitTextTrimmed(headRoot, ["rev-parse", "HEAD"]),
    );
    for (const path of [".claude/hooks/work-guard.ts", ".claude/hooks/agent-guard.ts"]) {
      expect(gitTextTrimmed(executionRoot, ["hash-object", "--", path])).toBe(
        gitTextTrimmed(headRoot, ["rev-parse", `HEAD:${path}`]),
      );
    }
    box = gitFixture();
    for (const path of ["clean.txt", "foreign.txt"])
      writeFileSync(join(box.repo, path), "baseline\n");
    box.git(["add", "--", "clean.txt", "foreign.txt", "ut-tdd.project.json"]);
    box.git(["commit", "-qm", "source guard baseline"]);
    writeFileSync(join(box.repo, "foreign.txt"), "uncommitted foreign\n");
    for (const item of cases) {
      const baseline = invoke(item);
      if (baseline.status !== item.code)
        throw new Error(`unexpected baseline ${key(item)}: ${baseline.stderr}`);
      controls.set(key(item), baseline);
      const observation = createE4Observation();
      observations.push(observation);
      const startedAt = Date.now();
      const output = invoke(item, observation.env);
      const endedAt = Date.now();
      optIn.set(key(item), {
        output,
        startedAt,
        endedAt,
        records: readE4Receipts(observation),
        reservation: observation.reservation,
      });
    }
  }, 600000);
  afterAll(() => {
    for (const observation of observations) disposeE4Observation(observation);
    box?.cleanup();
  });

  it.each([
    "unset",
    "empty",
  ] as const)("does not mutate any path when opt-in is %s with a valid independent reservation", (mode) => {
    for (const item of cases) {
      const observation = createE4Observation();
      try {
        const trace = tracing(observation.root);
        const reservationEnv = { ...observation.env };
        delete reservationEnv.UT_TDD_E4_HOOK_EVIDENCE_DIR;
        const env = {
          ...reservationEnv,
          ...trace.env,
          UT_E4_FS_WATCH_ROOT: observation.root,
          ...(mode === "empty" ? { UT_TDD_E4_HOOK_EVIDENCE_DIR: "" } : {}),
        };
        expect(invoke(item, env)).toEqual(controls.get(key(item)));
        expectNoWrites(trace.log, observation.hooks);
        // Mutation events are global; writes outside the watched hooks directory must also fail.
        expectNoMutations(trace.log);
        expect(readE4Receipts(observation)).toEqual([]);
        expect(
          traceEvents(trace.log).filter((event) =>
            event.paths.some((path) => path === join(observation.root, "e4-run.json")),
          ),
        ).toEqual([]);
      } finally {
        disposeE4Observation(observation);
      }
    }
  }, 300000);

  it.each(cases)("keeps $guard $decision unchanged with opt-in", (item) => {
    expect(controls.get(key(item))?.status).toBe(item.code);
    expect(optIn.get(key(item))?.output).toEqual(controls.get(key(item)));
  });

  it.each(cases)("validates any existing $guard $decision receipt independently", (item) => {
    const observed = optIn.get(key(item));
    if (!observed) throw new Error("missing setup observation");
    expect(observed.records.length).toBeLessThanOrEqual(1);
    if (observed.records.length === 1) {
      assertE4Receipt(observed.records[0], {
        ...observed.reservation,
        guard: item.guard,
        toolUseId: key(item),
        decision: item.decision,
        exitCode: item.code,
        message: item.decision === "deny" ? /BLOCK|denied|blocked/i : "",
      });
      const timing = observed.records[0] as { startedAt: number; endedAt: number };
      expect(timing.startedAt).toBeGreaterThanOrEqual(observed.startedAt);
      expect(timing.endedAt).toBeLessThanOrEqual(observed.endedAt);
      expect(JSON.stringify(observed.records[0])).not.toContain("e4-private-payload-7c3c");
      expect(JSON.stringify(observed.records[0])).not.toContain(box.repo.replaceAll("\\", "\\\\"));
    }
  });

  it.fails.each(cases)("records the completed $guard $decision invocation", (item) => {
    const observed = optIn.get(key(item));
    if (!observed) throw new Error("missing setup observation");
    expect(observed.records).toHaveLength(1);
  });

  it.each([
    ["runId", "different-run"],
    ["os", "different-os"],
    ["phase", "different-phase"],
    ["evidenceDir", "different-path"],
  ] as const)(
    "rejects %s reservation mismatch",
    (field, value) => {
      const observation = createE4Observation();
      try {
        writeFileSync(
          join(observation.root, "e4-run.json"),
          JSON.stringify({ ...observation.reservation, [field]: value }),
        );
        const trace = tracing(observation.root);
        for (const item of [cases[0], cases[3]])
          expect(invoke(item, { ...observation.env, ...trace.env })).toEqual(
            controls.get(key(item)),
          );
        expect(readdirSync(observation.hooks)).toEqual([]);
        expectNoWrites(trace.log, observation.hooks);
      } finally {
        disposeE4Observation(observation);
      }
    },
    150000,
  );

  it.each([
    "runId",
    "os",
    "phase",
    "evidenceDir",
  ] as const)("rejects missing %s reservation", (field) => {
    const observation = createE4Observation();
    try {
      const metadata: Record<string, unknown> = { ...observation.reservation };
      delete metadata[field];
      writeFileSync(join(observation.root, "e4-run.json"), JSON.stringify(metadata));
      const trace = tracing(observation.root);
      for (const item of [cases[0], cases[3]])
        expect(invoke(item, { ...observation.env, ...trace.env })).toEqual(controls.get(key(item)));
      expect(readdirSync(observation.hooks)).toEqual([]);
      expectNoWrites(trace.log, observation.hooks);
    } finally {
      disposeE4Observation(observation);
    }
  }, 150000);

  for (const shape of ["leaf", "ancestor", "sidecar"] as const) {
    it(`rejects a ${shape} link`, ({ skip }) => {
      const observation = createE4Observation();
      try {
        const target = join(observation.root, "target");
        mkdirSync(target);
        const kind = process.platform === "win32" ? "junction" : "dir";
        let destination = observation.hooks;
        if (shape === "leaf") {
          destination = join(observation.root, "leaf-link");
          symlinkSync(target, destination, kind);
        } else if (shape === "ancestor") {
          mkdirSync(join(target, "hooks"));
          const link = join(observation.root, "parent-link");
          symlinkSync(target, link, kind);
          destination = join(link, "hooks");
        } else {
          const real = join(observation.root, "real-run.json");
          const linkedParent = join(observation.root, "linked-run");
          mkdirSync(linkedParent);
          mkdirSync(join(linkedParent, "hooks"));
          destination = join(linkedParent, "hooks");
          writeFileSync(
            real,
            JSON.stringify({ ...observation.reservation, evidenceDir: destination }),
          );
          try {
            symlinkSync(real, join(linkedParent, "e4-run.json"), "file");
          } catch (error) {
            if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM")
              return skip();
            throw error;
          }
        }
        if (shape !== "sidecar")
          writeFileSync(
            join(observation.root, "e4-run.json"),
            JSON.stringify({ ...observation.reservation, evidenceDir: destination }),
          );
        const trace = tracing(observation.root);
        for (const item of [cases[0], cases[3]])
          expect(
            invoke(item, {
              ...observation.env,
              ...trace.env,
              UT_TDD_E4_HOOK_EVIDENCE_DIR: destination,
            }),
          ).toEqual(controls.get(key(item)));
        expect(readdirSync(shape === "leaf" ? target : destination)).toEqual([]);
        expectNoWrites(trace.log, shape === "leaf" ? target : destination);
      } finally {
        disposeE4Observation(observation);
      }
    }, 150000);
  }

  describe("completion collision", () => {
    const sentinel = "e4-collision-sentinel-5a1c";
    let observation: ReturnType<typeof createE4Observation>;
    let outcome: Output;
    let events: Array<{ op: string; paths: string[] }>;
    beforeAll(() => {
      observation = createE4Observation();
      const trace = tracing(observation.root);
      outcome = invoke(cases[1], {
        ...observation.env,
        ...trace.env,
        UT_E4_COLLISION_ROOT: observation.hooks,
        UT_E4_COLLISION_SENTINEL: sentinel,
      });
      events = readFileSync(trace.log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    }, 120000);
    afterAll(() => {
      if (observation) disposeE4Observation(observation);
    });
    it("preserves the guard result and any injected sentinel", () => {
      expect(outcome).toEqual(controls.get(key(cases[1])));
      const collisions = events.filter((event) => event.op === "collision-injected");
      expect(collisions.length).toBeLessThanOrEqual(1);
      if (collisions.length === 1) {
        const path = collisions[0].paths[0];
        expect(relative(observation.hooks, path)).not.toMatch(/^(?:\.\.|[/])/);
        expect(
          events.some((event) => event.op !== "collision-injected" && event.paths.includes(path)),
        ).toBe(true);
        expect(readFileSync(path, "utf8")).toBe(sentinel);
        expect(readdirSync(observation.hooks)).toEqual([relative(observation.hooks, path)]);
      }
    });
    it.fails("attempts completion against an existing receipt without clobbering it", () => {
      expect(events.filter((event) => event.op === "collision-injected")).toHaveLength(1);
    });
  });

  describe("parallel invocations", () => {
    let observation: ReturnType<typeof createE4Observation>;
    let outputs: Output[];
    let records: unknown[];
    let startedAt: number;
    let endedAt: number;
    beforeAll(async () => {
      observation = createE4Observation();
      const launch = (item: Case) =>
        new Promise<Output>((resolve, reject) => {
          const child = spawn(process.execPath, args(item.guard), {
            cwd: box.repo,
            env: { ...box.env, UT_TDD_ALLOW_RAW_AGENT: "", ...observation.env },
            windowsHide: true,
            stdio: ["pipe", "pipe", "pipe"],
          });
          const timer = setTimeout(() => child.kill(), 60000);
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (chunk: Buffer) => {
            stdout += chunk.toString();
          });
          child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString();
          });
          child.on("error", (error) => {
            clearTimeout(timer);
            reject(error);
          });
          child.on("close", (status, signal) => {
            clearTimeout(timer);
            signal || status === null
              ? reject(new Error(`guard failed to close: ${signal}`))
              : resolve({ status, stdout, stderr });
          });
          child.stdin.end(
            JSON.stringify({
              hook_event_name: "PreToolUse",
              session_id: "e4-source-fixture",
              tool_use_id: key(item),
              tool_name: item.tool,
              tool_input: { ...item.input, prompt: "e4-private-payload-7c3c" },
            }),
          );
        });
      startedAt = Date.now();
      outputs = await Promise.all([launch(cases[0]), launch(cases[1])]);
      endedAt = Date.now();
      records = readE4Receipts(observation);
    }, 180000);
    afterAll(() => {
      if (observation) disposeE4Observation(observation);
    });
    it("keeps both independently observed guard results", () => {
      expect(outputs).toEqual([controls.get(key(cases[0])), controls.get(key(cases[1]))]);
      expect(records.length).toBeLessThanOrEqual(2);
      if (records.length === 2) {
        expect(records.map((record) => (record as { toolUseId: string }).toolUseId).sort()).toEqual(
          [key(cases[0]), key(cases[1])].sort(),
        );
        for (const item of [cases[0], cases[1]]) {
          const record = records.find(
            (value) => (value as { toolUseId: string }).toolUseId === key(item),
          );
          assertE4Receipt(record, {
            ...observation.reservation,
            guard: item.guard,
            toolUseId: key(item),
            decision: item.decision,
            exitCode: item.code,
            message: item.decision === "deny" ? /BLOCK|denied|blocked/i : "",
          });
          const timing = record as { startedAt: number; endedAt: number };
          expect(timing.startedAt).toBeGreaterThanOrEqual(startedAt);
          expect(timing.endedAt).toBeLessThanOrEqual(endedAt);
        }
      }
    });
    it.fails("records both distinct invocations without clobbering", () => {
      expect(records).toHaveLength(2);
    });
  });

  it("does not write into source consumer .ut-tdd when it is the destination", () => {
    const observation = createE4Observation();
    try {
      const protectedParent = join(box.repo, ".ut-tdd", "e4-protected");
      const protectedDir = join(protectedParent, "hooks");
      mkdirSync(protectedDir, { recursive: true });
      writeFileSync(
        join(protectedParent, "e4-run.json"),
        JSON.stringify({ ...observation.reservation, evidenceDir: protectedDir }),
      );
      const sentinel = join(protectedDir, "sentinel");
      writeFileSync(sentinel, "untouched");
      const before = readdirSync(protectedDir);
      const input = cases[0];
      const trace = tracing(observation.root);
      expect(
        invoke(input, {
          ...observation.env,
          ...trace.env,
          UT_TDD_E4_HOOK_EVIDENCE_DIR: protectedDir,
        }),
      ).toEqual(controls.get(key(input)));
      expectNoWrites(trace.log, protectedParent);
      expect(readdirSync(protectedDir)).toEqual(before);
      expect(readFileSync(sentinel, "utf8")).toBe("untouched");
    } finally {
      disposeE4Observation(observation);
    }
  }, 120000);
});
