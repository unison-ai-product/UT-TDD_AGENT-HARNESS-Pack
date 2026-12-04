/** Consumer fixtures only; HFACC-019 clock/timer deltas and HFACC-023 published-build/physical-host E4 remain unverified. */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";

import {
  assertE4Receipt,
  createE4Observation,
  disposeE4Observation,
  type E4Observation,
  guardTraceNodeOptions,
  guardTracePreloadPath,
  readE4MutationTrace,
  readE4Receipts,
} from "./support/e4-guard-observation.ts";
import { describe, expect, heavyAfterAll, heavyBeforeAll, it } from "./support/hook-bounds.ts";
import {
  createCleanPack,
  createConsumerProject,
  fixtureRoots,
  removeFixtureTree,
  setupConsumerFromPack,
  writeConsumerRuntimeInput,
} from "./support/pack-consumer-runtime.ts";

const executionRoot = process.env.UT_TDD_TEST_EXECUTION_ROOT;
if (!executionRoot) throw new Error("consumer guard tests require the test execution snapshot");

type Guard = "work-guard" | "agent-guard";
type Case = {
  guard: Guard;
  name: string;
  input: { tool_name: string; tool_input: Record<string, string> };
  code: number;
};
type Hook = { command: string; args: string[] };
type Entry = { matcher: string; hooks: Hook[] };

describe("consumer registered guard observation", () => {
  let consumer = "";
  let traceRoot = "";
  let entries: Entry[] = [];
  const observations: E4Observation[] = [];
  const cases: Case[] = [
    {
      guard: "work-guard",
      name: "work-allow",
      input: { tool_name: "Edit", tool_input: { file_path: "README.md" } },
      code: 0,
    },
    {
      guard: "work-guard",
      name: "work-deny",
      input: { tool_name: "Edit", tool_input: { file_path: "foreign.md" } },
      code: 2,
    },
    {
      guard: "agent-guard",
      name: "agent-allow",
      input: { tool_name: "Agent", tool_input: { model: "sonnet" } },
      code: 0,
    },
    {
      guard: "agent-guard",
      name: "agent-deny",
      input: { tool_name: "Agent", tool_input: { subagent_type: "not-allowed", model: "sonnet" } },
      code: 2,
    },
  ];
  const observed = new Map<
    string,
    { fixture: E4Observation; count: number; before: number; after: number; stderr: string }
  >();
  let lastBounds = { before: 0, after: 0 };
  const baselines = new Map<string, ReturnType<typeof invoke>>();

  function traceEnv(preloadPath = guardTracePreloadPath()): {
    NODE_OPTIONS: string;
    UT_E4_FS_TRACE: string;
  } {
    return {
      NODE_OPTIONS: guardTraceNodeOptions(preloadPath),
      UT_E4_FS_TRACE: join(traceRoot, "trace.jsonl"),
    };
  }

  type FsTraceEvent = { op: string; paths: string[] };
  function traceEvents(path: string): FsTraceEvent[] {
    return readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as FsTraceEvent);
  }
  function normalizeMutationPath(value: string, roots: string[]): string {
    for (const [index, root] of roots.entries()) {
      if (root && within(value, root)) {
        const suffix = relative(root, value).replaceAll("\\", "/");
        return `<root-${index}>${suffix ? `/${suffix}` : ""}`;
      }
    }
    return value.replaceAll("\\", "/");
  }
  function guardOutput(result: ReturnType<typeof invoke> | undefined) {
    if (!result) throw new Error("missing no-opt-in guard baseline");
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      writes: result.writes,
    };
  }

  function within(path: string, root: string): boolean {
    const rel = relative(root, path);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  }

  function invoke(test: Case, extra: NodeJS.ProcessEnv = {}, additionalForbidden: string[] = []) {
    const matcher = test.guard === "work-guard" ? "Edit|Write|MultiEdit" : "Agent|Task";
    const hook = entries.find((entry) => entry.matcher === matcher)?.hooks[0];
    if (!hook || hook.command !== "node" || !hook.args.join(" ").includes(test.guard))
      throw new Error(`missing registered ${test.guard}`);
    const args = hook.args.map((arg) => arg.replaceAll("$" + "{CLAUDE_PROJECT_DIR}", consumer));
    const trace = traceEnv();
    writeFileSync(trace.UT_E4_FS_TRACE, "");
    const isolatedEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^(UT_TDD|UT_E4|GIT)/i.test(key)),
    );
    const env = {
      ...isolatedEnv,
      CLAUDE_PROJECT_DIR: consumer,
      UT_TDD_PROJECT_DIR: consumer,
      ...extra,
      ...trace,
    };
    const before = Date.now();
    const result = spawnSync(process.execPath, args, {
      cwd: consumer,
      env,
      encoding: "utf8",
      windowsHide: true,
      timeout: 120_000,
      input: JSON.stringify({
        ...test.input,
        tool_input: { ...test.input.tool_input, prompt: "E4_PRIVATE_INPUT_SENTINEL" },
        session_id: "e4-consumer",
        tool_use_id: test.name,
      }),
    });
    lastBounds = { before, after: Date.now() };
    if (result.error || result.signal || result.status === null)
      throw result.error ?? new Error(`guard terminated: ${result.signal}`);
    const events = traceEvents(trace.UT_E4_FS_TRACE);
    expect(
      events.filter((event) => event.op === "preload").length,
      `${test.name}: bootstrap and consumer launcher preload; stderr=${result.stderr}`,
    ).toBeGreaterThanOrEqual(2);
    const forbiddenRoots = [
      join(consumer, ".ut-tdd"),
      join(executionRoot ?? "", ".ut-tdd"),
      ...additionalForbidden,
    ].filter(existsSync);
    const writes = events.filter((event) =>
      event.paths.some((path) => forbiddenRoots.some((root) => within(path, root))),
    );
    const roots = [consumer, executionRoot ?? "", traceRoot, ...additionalForbidden];
    const mutations = readE4MutationTrace(trace.UT_E4_FS_TRACE)
      .map((event) => ({
        op: event.op,
        paths: event.paths.map((path) => normalizeMutationPath(path, roots)),
      }))
      .sort((left, right) =>
        `${left.op}:${left.paths.join("\n")}`.localeCompare(
          `${right.op}:${right.paths.join("\n")}`,
        ),
      );
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      writes,
      mutations,
    };
  }

  heavyBeforeAll(["pack", 420_000], async () => {
    const pack = createCleanPack();
    traceRoot = mkdtempSync(join(tmpdir(), "ut-e4-consumer-trace-"));
    fixtureRoots.push(traceRoot);
    consumer = createConsumerProject("fixture/e4-guard-consumer");
    setupConsumerFromPack(pack, consumer, await writeConsumerRuntimeInput(pack, consumer));
    removeFixtureTree(pack);
    writeFileSync(join(consumer, "foreign.md"), "foreign edit\n");
    entries = (
      JSON.parse(readFileSync(join(consumer, ".claude", "settings.json"), "utf8")) as {
        hooks: { PreToolUse: Entry[] };
      }
    ).hooks.PreToolUse;
    for (const test of cases) {
      const baseline = invoke(test, { UT_TDD_E4_HOOK_EVIDENCE_DIR: "" });
      const target = test.input.tool_input.file_path;
      const targetStatus =
        baseline.status !== test.code && target
          ? spawnSync("git", ["status", "--porcelain", "--untracked-files=all", "--", target], {
              cwd: consumer,
              encoding: "utf8",
              windowsHide: true,
            })
          : undefined;
      expect(
        baseline.status,
        [
          `${test.name}: stderr=${baseline.stderr}`,
          `git status target=${targetStatus?.stdout?.trim() ?? ""}`,
          `git error=${targetStatus?.stderr?.trim() ?? ""}`,
        ].join("; "),
      ).toBe(test.code);
      if (test.code === 2)
        expect(baseline.stderr).toMatch(
          test.guard === "work-guard" ? /uncommitted/ : /not an allowed generic type/,
        );
      baselines.set(test.name, baseline);
      const fixture = createE4Observation();
      observations.push(fixture);
      const actual = invoke(test, fixture.env);
      expect(guardOutput(actual), test.name).toEqual(guardOutput(baseline));
      observed.set(test.name, {
        fixture,
        count: readdirSync(fixture.hooks).length,
        stderr: baseline.stderr,
        ...lastBounds,
      });
    }
  });

  heavyAfterAll("teardown", () => {
    for (const fixture of observations) disposeE4Observation(fixture);
    for (const root of fixtureRoots.splice(0)) removeFixtureTree(root);
  });

  it("calibrates Node mutation tracing for transient create and removal", () => {
    const env = traceEnv();
    writeFileSync(env.UT_E4_FS_TRACE, "");
    const target = join(traceRoot, "calibration");
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        "const fs=require('node:fs'); fs.writeFileSync(process.argv[1],'x'); fs.readFileSync(process.argv[1]); fs.unlinkSync(process.argv[1])",
        target,
      ],
      {
        env: { ...process.env, ...env, UT_E4_FS_WATCH_ROOT: traceRoot },
        encoding: "utf8",
        windowsHide: true,
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const events = traceEvents(env.UT_E4_FS_TRACE);
    expect(events.some((event) => event.op === "preload")).toBe(true);
    expect(
      events.some((event) => event.op === "writeFileSync" && event.paths.includes(target)),
    ).toBe(true);
    expect(
      events.some((event) => event.op === "readFileSync" && event.paths.includes(target)),
    ).toBe(true);
    expect(events.some((event) => event.op === "unlinkSync" && event.paths.includes(target))).toBe(
      true,
    );
    expect(existsSync(target)).toBe(false);
  });

  it("loads the filesystem trace preload from a path containing spaces", () => {
    const spacedRoot = join(traceRoot, "node options path with spaces");
    mkdirSync(spacedRoot, { recursive: true });
    const preload = join(spacedRoot, "filesystem trace preload.cjs");
    copyFileSync(guardTracePreloadPath(), preload);
    const env = traceEnv(preload);
    writeFileSync(env.UT_E4_FS_TRACE, "");
    const result = spawnSync(process.execPath, ["-e", "process.exit(0)"], {
      env: { ...process.env, ...env },
      encoding: "utf8",
      windowsHide: true,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(traceEvents(env.UT_E4_FS_TRACE).some((event) => event.op === "preload")).toBe(true);
  });

  it("CANDIDATE-U-HFACC-019: unset and empty opt-in do not mutate beyond the no-opt-in baseline", () => {
    for (const test of cases) {
      const fixture = createE4Observation();
      observations.push(fixture);
      const reservationEnv = { ...fixture.env };
      delete reservationEnv.UT_TDD_E4_HOOK_EVIDENCE_DIR;
      const watch = { ...reservationEnv, UT_E4_FS_WATCH_ROOT: fixture.root };
      const absent = invoke(test, watch, [fixture.root]);
      const empty = invoke(test, { ...watch, UT_TDD_E4_HOOK_EVIDENCE_DIR: "" }, [fixture.root]);
      const baseline = baselines.get(test.name);
      expect(guardOutput(absent), test.name).toEqual(guardOutput(baseline));
      expect(guardOutput(empty), test.name).toEqual(guardOutput(absent));
      expect(absent.mutations, test.name).toEqual(baseline?.mutations);
      expect(empty.mutations, test.name).toEqual(absent.mutations);
      expect(readE4Receipts(fixture), test.name).toEqual([]);
    }
  }, 120_000);

  for (const test of cases) {
    it.fails(`CANDIDATE-U-HFACC-020: consumer ${test.name} records the real completed invocation`, () => {
      expect(observed.get(test.name)?.count).toBe(1);
    });
    it(`CANDIDATE-U-HFACC-020: any consumer ${test.name} receipt is valid`, () => {
      const value = observed.get(test.name);
      if (!value) throw new Error("fixture setup did not complete");
      const receipts = readE4Receipts(value.fixture);
      expect(receipts.length).toBeLessThanOrEqual(1);
      if (receipts.length === 0) return;
      assertE4Receipt(receipts[0], {
        ...value.fixture.reservation,
        guard: test.guard,
        toolUseId: test.name,
        decision: test.code === 0 ? "allow" : "deny",
        exitCode: test.code,
        message:
          test.code === 0
            ? ""
            : test.guard === "work-guard"
              ? /uncommitted/
              : /not an allowed generic type/,
      });
      const receipt = receipts[0] as { startedAt: number; endedAt: number };
      const serialized = JSON.stringify(receipt);
      expect(serialized).not.toContain("E4_PRIVATE_INPUT_SENTINEL");
      expect(serialized).not.toContain(consumer.replaceAll("\\", "\\\\"));
      expect(serialized).not.toContain("foreign.md");
      if (value.stderr.trim())
        expect(serialized).not.toContain(JSON.stringify(value.stderr.trim()).slice(1, -1));
      expect(receipt.startedAt).toBeGreaterThanOrEqual(value.before);
      expect(receipt.endedAt).toBeLessThanOrEqual(value.after);
    });
  }

  for (const key of ["UT_TDD_E4_RUN_ID", "UT_TDD_E4_OS", "UT_TDD_E4_PHASE"] as const) {
    for (const invalid of ["", "mismatch"]) {
      it(`CANDIDATE-U-HFACC-022: consumer rejects ${key}=${invalid || "empty"} without changing guard output`, () => {
        for (const test of cases) {
          const fixture = createE4Observation();
          observations.push(fixture);
          const baseline = baselines.get(test.name);
          expect(baseline, test.name).toBeDefined();
          expect(
            invoke(test, { ...fixture.env, [key]: invalid }, [fixture.hooks]),
            test.name,
          ).toEqual(baseline);
          expect(readE4Receipts(fixture), test.name).toEqual([]);
        }
      }, 120_000);
    }
  }

  for (const key of ["runId", "os", "phase", "evidenceDir"] as const) {
    it(`CANDIDATE-U-HFACC-022: consumer rejects mismatched manifest ${key}`, () => {
      for (const test of cases) {
        const fixture = createE4Observation();
        observations.push(fixture);
        writeFileSync(
          join(fixture.root, "e4-run.json"),
          JSON.stringify({ ...fixture.reservation, [key]: "mismatch" }),
        );
        const baseline = baselines.get(test.name);
        expect(baseline, test.name).toBeDefined();
        expect(invoke(test, fixture.env, [fixture.hooks]), test.name).toEqual(baseline);
        expect(readE4Receipts(fixture), test.name).toEqual([]);
      }
    }, 120_000);
  }

  it("CANDIDATE-U-HFACC-022: a reserved destination inside consumer .ut-tdd is rejected", () => {
    for (const test of cases) {
      const fixture = createE4Observation();
      observations.push(fixture);
      const parent = join(consumer, ".ut-tdd", `e4-invalid-${test.name}`);
      const forbidden = join(parent, "hooks");
      mkdirSync(forbidden, { recursive: true });
      writeFileSync(
        join(parent, "e4-run.json"),
        JSON.stringify({ ...fixture.reservation, evidenceDir: forbidden }),
      );
      const baseline = baselines.get(test.name);
      expect(baseline, test.name).toBeDefined();
      expect(
        guardOutput(
          invoke(test, { ...fixture.env, UT_TDD_E4_HOOK_EVIDENCE_DIR: forbidden }, [fixture.hooks]),
        ),
        test.name,
      ).toEqual(guardOutput(baseline));
      expect(readdirSync(forbidden), test.name).toEqual([]);
      expect(readE4Receipts(fixture), test.name).toEqual([]);
    }
  }, 120_000);

  for (const kind of ["leaf", "ancestor", "manifest"] as const) {
    it(`CANDIDATE-U-HFACC-022: rejects ${kind} link without observer writes`, ({ skip }) => {
      for (const test of cases) {
        const fixture = createE4Observation();
        observations.push(fixture);
        let destination = fixture.hooks;
        if (kind === "leaf") {
          destination = join(fixture.root, "linked-hooks");
          symlinkSync(
            fixture.hooks,
            destination,
            process.platform === "win32" ? "junction" : "dir",
          );
        } else if (kind === "ancestor") {
          const link = join(traceRoot, `ancestor-${randomUUID()}`);
          symlinkSync(fixture.root, link, process.platform === "win32" ? "junction" : "dir");
          destination = join(link, "hooks");
        } else {
          const manifest = join(fixture.root, "e4-run.json");
          const realManifest = join(fixture.root, "actual-run.json");
          const bytes = readFileSync(manifest);
          writeFileSync(realManifest, bytes);
          // Replace the normal file with a link to an independently stored manifest.
          unlinkSync(manifest);
          try {
            symlinkSync(realManifest, manifest, "file");
          } catch (error) {
            if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM")
              skip();
            throw error;
          }
        }
        if (kind !== "manifest")
          writeFileSync(
            join(fixture.root, "e4-run.json"),
            JSON.stringify({ ...fixture.reservation, evidenceDir: destination }),
          );
        const baseline = baselines.get(test.name);
        expect(baseline, test.name).toBeDefined();
        expect(
          guardOutput(
            invoke(test, { ...fixture.env, UT_TDD_E4_HOOK_EVIDENCE_DIR: destination }, [
              fixture.hooks,
              destination,
            ]),
          ),
          test.name,
        ).toEqual(guardOutput(baseline));
        expect(readE4Receipts(fixture), test.name).toEqual([]);
      }
    }, 120_000);
  }
});
