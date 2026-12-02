import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  gitFixture,
  workGuardEntrypoints,
  workGuardInput,
} from "./support/runtime-hook-git-fixture.ts";

const observedKeys = ["GIT_OPTIONAL_LOCKS", "HGIT_TEST_PRESERVE"] as const;
const parentValues = { GIT_OPTIONAL_LOCKS: "1", HGIT_TEST_PRESERVE: "parent-value" };
const gitTimeoutMs = 25_000;
const consumerGuardTimeoutMs = 90_000;

type TraceEvent = {
  event: string;
  sid?: string;
  argv?: string[];
  param?: string;
  value?: string;
};

type ChildObservation = {
  argv: string[];
  environment: Record<(typeof observedKeys)[number], string | null>;
};

type Runner = (args: string[], options: Record<string, unknown>) => unknown;
type GuardSpawnResult = { error?: Error; status: number | null; stderr: string };

type RunnerImport = { kind: "loaded"; run: unknown } | { kind: "missing-module" };

function traceEvents(path: string): TraceEvent[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TraceEvent);
}

function childObservation(events: TraceEvent[], expectedArgs: string[]): ChildObservation | null {
  const calls = events.filter(
    ({ event, argv }) => event === "start" && argv?.slice(1).join("\0") === expectedArgs.join("\0"),
  );
  if (calls.length !== 1 || !calls[0].sid) return null;
  const environment = Object.fromEntries(
    events
      .filter(({ event, sid }) => event === "def_param" && sid === calls[0].sid)
      .flatMap(({ param, value }) => (param && value !== undefined ? [[param, value]] : [])),
  ) as Record<(typeof observedKeys)[number], string | null>;
  return {
    argv: calls[0].argv?.slice(1) ?? [],
    environment: {
      GIT_OPTIONAL_LOCKS: environment.GIT_OPTIONAL_LOCKS ?? null,
      HGIT_TEST_PRESERVE: environment.HGIT_TEST_PRESERVE ?? null,
    },
  };
}

async function importRunner(url: URL): Promise<RunnerImport> {
  if (!statSync(url, { throwIfNoEntry: false })) return { kind: "missing-module" };
  const module = (await import(url.href)) as { runHookReadOnlyGit?: unknown };
  return { kind: "loaded", run: module.runHookReadOnlyGit };
}

describe("HGIT-005 hook Git runner runtime contract", () => {
  let fixture: ReturnType<typeof gitFixture>;
  let runnerImport: RunnerImport;
  let runnerUrl: URL;
  let productionGuard: GuardSpawnResult;
  let productionRead: ChildObservation | null;

  beforeAll(async () => {
    fixture = gitFixture();
    const { root, repo, git, env } = fixture;
    git(["add", "--", "ut-tdd.project.json"]);
    git(["commit", "-qm", "fixture baseline"]);
    writeFileSync(join(repo, "foreign.txt"), "uncommitted fixture change\n");

    const executionRoot = process.env.UT_TDD_TEST_EXECUTION_ROOT;
    if (!executionRoot) throw new Error("The test execution snapshot is required");
    runnerUrl = pathToFileURL(join(executionRoot, "src", "git", "hook-read-only-git.ts"));
    runnerImport = await importRunner(runnerUrl);

    const trace = join(root, "production-work-guard.trace2.jsonl");
    const hookEnv = {
      ...env,
      ...parentValues,
      GIT_TRACE2_ENV_VARS: observedKeys.join(","),
      GIT_TRACE2_EVENT: trace,
    };
    productionGuard = spawnSync(process.execPath, workGuardEntrypoints["consumer command"], {
      cwd: repo,
      env: hookEnv,
      encoding: "utf8",
      input: workGuardInput("foreign.txt"),
      timeout: consumerGuardTimeoutMs,
      windowsHide: true,
    });
    productionRead = childObservation(traceEvents(trace), ["-C", repo, "status", "--porcelain"]);
  }, 60_000);

  afterAll(() => fixture?.cleanup());

  it("observes the current consumer work-guard production Git child independently", () => {
    expect(productionGuard.error).toBeUndefined();
    expect(productionGuard.status, productionGuard.stderr).toBe(2);
    expect(productionGuard.stderr).toContain("[ut-tdd-work-guard] BLOCK:");
    expect(productionRead?.argv).toEqual(["-C", fixture.repo, "status", "--porcelain"]);
    expect(["0", "1"]).toContain(productionRead?.environment.GIT_OPTIONAL_LOCKS);
    expect(productionRead?.environment.HGIT_TEST_PRESERVE).toBe(parentValues.HGIT_TEST_PRESERVE);
  });

  it("classifies an absent runner module separately from loader errors", () => {
    if (runnerImport.kind === "missing-module") {
      expect(existsSync(runnerUrl)).toBe(false);
      return;
    }
    expect(typeof runnerImport.run).toBe("function");
  });

  it("CANDIDATE-U-HGIT-005: deny unsafe argv before spawn and set optional locks only for read children", () => {
    expect(productionRead?.environment.GIT_OPTIONAL_LOCKS).toBe("0");
    expect(runnerImport.kind, "runner importer outcome").toBe("loaded");
    if (runnerImport.kind !== "loaded") return;

    expect(typeof runnerImport.run, "runner export").toBe("function");
    if (typeof runnerImport.run !== "function") return;
    const runHookReadOnlyGit = runnerImport.run as Runner;
    const baseEnv = {
      ...fixture.env,
      ...parentValues,
      GIT_TRACE2_ENV_VARS: observedKeys.join(","),
    };
    const options = (trace: string) => ({
      cwd: fixture.repo,
      env: { ...baseEnv, GIT_TRACE2_EVENT: trace },
      encoding: "utf8",
      timeout: gitTimeoutMs,
      windowsHide: true,
    });

    const allowedTrace = join(fixture.root, "runner-status.trace2.jsonl");
    const allowedResult = runHookReadOnlyGit(
      ["-C", fixture.repo, "status", "--porcelain"],
      options(allowedTrace),
    );
    expect(allowedResult).toBeTypeOf("string");
    const allowedObservation = childObservation(traceEvents(allowedTrace), [
      "-C",
      fixture.repo,
      "status",
      "--porcelain",
    ]);
    expect(allowedObservation?.environment.GIT_OPTIONAL_LOCKS).toBe("0");
    expect(allowedObservation?.environment.HGIT_TEST_PRESERVE).toBe(
      parentValues.HGIT_TEST_PRESERVE,
    );

    for (const [name, args] of [
      [
        "global-config",
        ["-c", "user.name=HGIT fixture", "-C", fixture.repo, "status", "--porcelain"],
      ],
      ["exec-path", ["--exec-path", fixture.root, "-C", fixture.repo, "status", "--porcelain"]],
      ["write-subcommand", ["-C", fixture.repo, "add", "--dry-run", "--", "ut-tdd.project.json"]],
    ] as const) {
      const trace = join(fixture.root, `runner-deny-${name}.trace2.jsonl`);
      expect(() => runHookReadOnlyGit([...args], options(trace)), `${name} must throw`).toThrow();
      expect(
        traceEvents(trace).filter(({ event }) => event === "start"),
        name,
      ).toEqual([]);
    }
  });
});
