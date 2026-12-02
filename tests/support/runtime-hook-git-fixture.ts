import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { removeTestTree } from "./temp-tree.ts";

const gitTimeoutMs = 25_000;
const tempPrefix = "ut-tdd-hook-git-locks-";

const executionRoot = process.env.UT_TDD_TEST_EXECUTION_ROOT;
if (!executionRoot) throw new Error("The test execution snapshot is required");

export const workGuardEntrypoints = {
  "source hook": [join(executionRoot, ".claude", "hooks", "work-guard.ts")],
  "consumer command": [join(executionRoot, "src", "cli.ts"), "hook", "work-guard"],
} as const;

export function gitFixture() {
  const tempRoot = realpathSync(tmpdir());
  const root = realpathSync(mkdtempSync(join(tempRoot, tempPrefix)));
  const repo = join(root, "repo");
  mkdirSync(repo);
  const config = join(root, "git-config");
  writeFileSync(config, "");
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(GIT_|UT_TDD_|CLAUDE_PROJECT_DIR$)/i.test(key),
    ),
  );
  env.GIT_CONFIG_GLOBAL = config;
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.CLAUDE_PROJECT_DIR = repo;
  env.UT_TDD_PROJECT_DIR = repo;

  const runGit = (args: string[], cwd = repo) =>
    spawnSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      timeout: gitTimeoutMs,
      windowsHide: true,
    });
  const git = (args: string[], cwd = repo): string => {
    const run = runGit(args, cwd);
    if (run.error || run.status !== 0) {
      throw new Error(`${args.join(" ")}: ${run.error?.message ?? run.stderr}`);
    }
    return run.stdout.trimEnd();
  };
  const init = (cwd: string): void => {
    git(["init", "-q"], cwd);
    git(["config", "user.email", "fixture@example.invalid"], cwd);
    git(["config", "user.name", "UT-TDD Git fixture"], cwd);
    git(["config", "core.autocrlf", "false"], cwd);
    git(["config", "status.renames", "true"], cwd);
  };
  const cleanup = () => {
    if (dirname(root) !== tempRoot || !basename(root).startsWith(tempPrefix)) {
      throw new Error("unexpected fixture cleanup root");
    }
    removeTestTree(root);
  };
  try {
    init(repo);
    writeFileSync(join(repo, "ut-tdd.project.json"), "{}\n");
  } catch (error) {
    cleanup();
    throw error;
  }
  return { root, repo, env, runGit, git, init, cleanup };
}

export function workGuardInput(filePath: string): string {
  return JSON.stringify({
    hook_event_name: "PreToolUse",
    session_id: "hook-git-lock-fixture",
    tool_name: "Edit",
    tool_input: { file_path: filePath },
  });
}

type TraceEvent = {
  event: string;
  sid: string;
  argv?: string[];
  category?: string;
  label?: string;
};

function trace2(path: string): TraceEvent[] {
  if (!existsSync(path)) return [];
  // A concurrent writer can leave an incomplete final record while the child runs.
  const lines = readFileSync(path, "utf8").split("\n");
  lines.pop();
  return lines.filter(Boolean).map((line) => JSON.parse(line) as TraceEvent);
}

async function waitForFile(path: string, child?: ChildProcess) {
  const deadline = Date.now() + gitTimeoutMs;
  while (!existsSync(path)) {
    if (child?.exitCode != null || child?.signalCode != null) {
      throw new Error("guard exited before its Git child reached the fixture boundary");
    }
    if (Date.now() >= deadline) throw new Error(`fixture did not reach ${basename(path)}`);
    await setTimeout(10);
  }
}

function shellArgument(path: string): string {
  return `'${path.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`;
}

export async function interruptWorkGuardStatus() {
  const fixture = gitFixture();
  const { root, repo, env, git, init, runGit, cleanup } = fixture;
  const ready = join(root, "nested-ready");
  const release = join(root, "nested-release");
  const done = join(root, "nested-done");
  const trace = join(root, "git-trace2.jsonl");
  const lockPath = join(repo, ".git", "index.lock");
  let child: ChildProcess | undefined;
  let closed: Promise<unknown> | undefined;
  try {
    const nested = join(repo, "nested");
    mkdirSync(nested);
    init(nested);
    writeFileSync(join(nested, "tracked.txt"), "nested baseline\n");
    git(["add", "tracked.txt"], nested);
    git(["commit", "-qm", "nested baseline"], nested);
    const nestedHead = git(["rev-parse", "HEAD"], nested);

    writeFileSync(
      join(repo, ".gitmodules"),
      '[submodule "nested"]\n\tpath = nested\n\turl = ./nested\n',
    );
    writeFileSync(join(repo, "foreign.txt"), "baseline\n");
    git(["add", ".gitmodules", "foreign.txt", "ut-tdd.project.json"]);
    git(["update-index", "--add", "--cacheinfo", `160000,${nestedHead},nested`]);
    git(["commit", "-qm", "outer baseline"]);
    writeFileSync(join(repo, "foreign.txt"), "foreign edit\n");

    // The outer status waits for nested status during status/worktrees, after
    // the outer command has decided whether to take its optional index lock.
    const monitor = join(root, "nested-fsmonitor.cjs");
    writeFileSync(
      monitor,
      [
        'const { existsSync, writeFileSync } = require("node:fs");',
        'writeFileSync(process.env.UT_TDD_TEST_GIT_READY, "ready");',
        "const deadline = Date.now() + 35_000;",
        "const wait = setInterval(() => {",
        "  if (existsSync(process.env.UT_TDD_TEST_GIT_RELEASE)) {",
        "    clearInterval(wait);",
        '    process.stdout.write("fixture-token\\0", () => {',
        '      writeFileSync(process.env.UT_TDD_TEST_GIT_DONE, "done");',
        "    });",
        "  } else if (Date.now() >= deadline) {",
        "    process.exit(1);",
        "  }",
        "}, 10);",
      ].join("\n"),
    );
    git(
      ["config", "core.fsmonitor", `${shellArgument(process.execPath)} ${shellArgument(monitor)}`],
      nested,
    );
    git(["config", "core.fsmonitorHookVersion", "2"], nested);

    if (existsSync(lockPath)) throw new Error("fixture started with a pre-existing index.lock");
    child = spawn(process.execPath, workGuardEntrypoints["consumer command"], {
      cwd: repo,
      env: {
        ...env,
        GIT_TRACE2_EVENT: trace,
        UT_TDD_TEST_GIT_READY: ready,
        UT_TDD_TEST_GIT_RELEASE: release,
        UT_TDD_TEST_GIT_DONE: done,
      },
      windowsHide: true,
    });
    closed = once(child, "close", { signal: AbortSignal.timeout(gitTimeoutMs) });
    closed.catch(() => {});
    child.stdout?.resume();
    child.stderr?.resume();
    child.stdin?.end(workGuardInput("foreign.txt"));
    await waitForFile(ready, child);

    const events = trace2(trace);
    const matching = events.filter(({ event, argv }) => {
      if (event !== "start" || argv?.length !== 5) return false;
      const [executable, repoFlag, directory, command, format] = argv;
      return (
        /^git(?:\.exe)?$/i.test(basename(executable)) &&
        repoFlag === "-C" &&
        resolve(directory) === repo &&
        command === "status" &&
        format === "--porcelain"
      );
    });
    if (matching.length !== 1) throw new Error("could not identify the guard's own Git child");
    const [outer] = matching;
    const nestedStatus = events.some(
      ({ event, sid, argv }) =>
        event === "start" &&
        sid.startsWith(`${outer.sid}/`) &&
        argv?.slice(1, 3).join(" ") === "status --porcelain=2",
    );
    const waiting = events.some(
      ({ event, sid, category, label }) =>
        event === "region_enter" &&
        sid === outer.sid &&
        category === "status" &&
        label === "worktrees",
    );
    const exited = events.some(({ event, sid }) => event === "exit" && sid === outer.sid);
    const pid = Number.parseInt(/-P([0-9a-f]{8})$/i.exec(outer.sid)?.[1] ?? "", 16);
    if (
      !nestedStatus ||
      !waiting ||
      exited ||
      !Number.isSafeInteger(pid) ||
      pid < 1 ||
      pid === child.pid ||
      pid === process.pid
    ) {
      throw new Error("Git Trace2 did not prove a live, repository-scoped guard child");
    }
    if (!process.kill(pid, "SIGKILL")) throw new Error("Git child was not interrupted");
    writeFileSync(release, "release");
    await waitForFile(done);
    await closed;

    const lockStayed = existsSync(lockPath);
    writeFileSync(join(repo, "retry.txt"), "ordinary post-interruption staging\n");
    const staged = runGit(["add", "--", "retry.txt"]);
    if (staged.error || staged.status === null)
      throw new Error("post-interruption Git add did not run");
    if (staged.status !== 0 && !staged.stderr.includes("index.lock")) {
      throw new Error(`post-interruption Git add failed for an unrelated reason: ${staged.stderr}`);
    }
    return { lockStayed, addStatus: staged.status };
  } finally {
    if (!existsSync(release)) writeFileSync(release, "release");
    if (child?.exitCode === null && child.signalCode === null) child.kill();
    await closed?.catch(() => {});
    if (existsSync(ready) && !existsSync(done)) await waitForFile(done);
    cleanup();
  }
}
