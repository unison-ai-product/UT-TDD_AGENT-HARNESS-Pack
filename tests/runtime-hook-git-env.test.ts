import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  gitFixture,
  workGuardEntrypoints,
  workGuardInput,
} from "./support/runtime-hook-git-fixture.ts";

const observedKeys = ["GIT_OPTIONAL_LOCKS", "HGIT_TEST_PRESERVE"] as const;
const ambient = { GIT_OPTIONAL_LOCKS: "1", HGIT_TEST_PRESERVE: "unrelated-fixture-value" };

type Observation = Record<(typeof observedKeys)[number], string | null>;
type TraceEvent = {
  event: string;
  sid: string;
  argv?: string[];
  param?: string;
  value?: string;
};

function observedEnvironment(env: NodeJS.ProcessEnv): Observation {
  return {
    GIT_OPTIONAL_LOCKS: env.GIT_OPTIONAL_LOCKS ?? null,
    HGIT_TEST_PRESERVE: env.HGIT_TEST_PRESERVE ?? null,
  };
}

function readGitEnvironment(trace: string, expectedArgs: string[]): Observation {
  const events = readFileSync(trace, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TraceEvent);
  const calls = events.filter(
    ({ event, argv }) => event === "start" && argv?.slice(1).join("\0") === expectedArgs.join("\0"),
  );
  expect(calls).toHaveLength(1);
  const entries = events
    .filter(({ event, sid }) => event === "def_param" && sid === calls[0].sid)
    .flatMap(({ param, value }) => (param && value !== undefined ? [[param, value]] : []));
  return observedEnvironment(Object.fromEntries(entries));
}

describe("environment isolation of work-guard Git subprocesses", () => {
  let fixture: ReturnType<typeof gitFixture>;
  let hookParent: { before: Observation; after: Observation };
  let reader: Observation;
  let writer: Observation;
  const testParent = observedEnvironment(process.env);

  beforeAll(() => {
    fixture = gitFixture();
    const { root, repo, git } = fixture;
    writeFileSync(join(repo, "foreign.txt"), "uncommitted foreign edit\n");
    const preload = join(root, "observe-hook-parent.mjs");
    const parentJson = join(root, "hook-parent.json");
    writeFileSync(
      preload,
      [
        'import { writeFileSync } from "node:fs";',
        "const path = process.env.HGIT_TEST_PARENT_PROBE;",
        'const keys = ["GIT_OPTIONAL_LOCKS", "HGIT_TEST_PRESERVE"];',
        "const read = () => Object.fromEntries(keys.map((key) => [key, process.env[key] ?? null]));",
        "const before = read();",
        'process.once("exit", () => writeFileSync(path, JSON.stringify({ before, after: read() })));',
      ].join("\n"),
    );
    const runOptions = { cwd: repo, encoding: "utf8", timeout: 60_000, windowsHide: true } as const;
    const env = {
      ...fixture.env,
      ...ambient,
      GIT_TRACE2_ENV_VARS: observedKeys.join(","),
    };

    const readerTrace = join(root, "reader.trace2.jsonl");
    const guard = spawnSync(
      process.execPath,
      ["--import", pathToFileURL(preload).href, ...workGuardEntrypoints["consumer command"]],
      {
        ...runOptions,
        env: { ...env, GIT_TRACE2_EVENT: readerTrace, HGIT_TEST_PARENT_PROBE: parentJson },
        input: workGuardInput("foreign.txt"),
      },
    );
    expect(guard.error).toBeUndefined();
    expect(guard.status, guard.stderr).toBe(2);
    expect(guard.stderr).toContain("[ut-tdd-work-guard] BLOCK:");
    hookParent = JSON.parse(readFileSync(parentJson, "utf8"));
    reader = readGitEnvironment(readerTrace, ["-C", repo, "status", "--porcelain"]);

    writeFileSync(join(repo, "staged.txt"), "ordinary staging through Git\n");
    const writerTrace = join(root, "writer.trace2.jsonl");
    const addArgs = ["-C", repo, "add", "--", "staged.txt"];
    const add = spawnSync("git", addArgs, {
      ...runOptions,
      env: { ...env, GIT_TRACE2_EVENT: writerTrace },
    });
    expect(add.error).toBeUndefined();
    expect(add.status, add.stderr).toBe(0);
    expect(git(["diff", "--cached", "--name-only"])).toBe("staged.txt");
    writer = readGitEnvironment(writerTrace, addArgs);
  }, 130_000);

  afterAll(() => fixture?.cleanup());

  it("CANDIDATE-U-HGIT-003 preserves the parent, a non-Git key, and a real git add", () => {
    expect(hookParent).toEqual({ before: ambient, after: ambient });
    expect(observedEnvironment(process.env)).toEqual(testParent);
    expect(reader.HGIT_TEST_PRESERVE).toBe(ambient.HGIT_TEST_PRESERVE);
    expect(writer).toEqual(ambient);
  });

  it("CANDIDATE-U-HGIT-003 sets optional locks off in the work-guard Git child", () => {
    expect(reader.GIT_OPTIONAL_LOCKS).toBe("0");
  });
});
