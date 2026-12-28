/**
 * issue #2106: hook の時間切れの後に `.git/index.lock` が残らないことを、実行器の経路で立証する
 * (FR-085 / AC-101 (b))。
 * 契約: dev/docs/design/harness/L6-function-design/human-free-acceptance.md §6、§9
 * test-design: dev/docs/test-design/harness/L7-unit/L7-human-free-acceptance-test-design.md の
 * CANDIDATE-U-HFACC-014 と、CANDIDATE-U-HFACC-016 の「どちらも lock が残らない」の部分。
 *
 * fixture は #1909 の `interruptWorkGuardStatus` と同じ手法を使う。入れ子の submodule の fsmonitor が、
 * 外側の `git status` を「optional な index lock を取るかを決めた後」で待たせる。そこで実行器の登録 timeout が
 * 切れ、実行器が process tree ごと終了させる。登録する command は小さな wrapper で、fixture の env と
 * hook の入力 (stdin) を付けて実 work-guard (または対照の素の `git status`) を起動する。実行器は env と
 * stdin を渡す口を持たないためである (実行器と work-guard は書き換えない)。
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runHookUnderHostTimeout } from "../src/acceptance/hook-host-runner.ts";
import { describe, expect, heavyIt } from "./support/hook-bounds.ts";
import {
  gitFixture,
  workGuardEntrypoints,
  workGuardInput,
} from "./support/runtime-hook-git-fixture.ts";

// 登録 timeout。work-guard の起動から `git status` が fsmonitor で待つまでを、負荷のかかった runner でも
// 収める値 (#1909 の fixture の待ち上限 25 秒と同じ)。到達しなかった場合は reached が false で落ちる。
const REGISTERED_TIMEOUT_S = 25;
const CASE_BOUND_MS = 120_000;
const MATCHER = "Edit|Write|MultiEdit";

const WRAPPER = `
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
const launch = JSON.parse(readFileSync(process.argv[2], "utf8"));
const child = spawn(launch.command, launch.args, {
  cwd: launch.cwd,
  env: launch.env,
  stdio: ["pipe", "ignore", "ignore"],
  windowsHide: true,
});
child.stdin.end(launch.input);
child.on("exit", (code) => process.exit(code ?? 1));
`;

function slash(path: string): string {
  return path.replaceAll("\\", "/");
}

function shellArgument(path: string): string {
  return `'${slash(path).replaceAll("'", "'\\''")}'`;
}

type Fixture = ReturnType<typeof gitFixture> & { ready: string; lockPath: string };

/** 外側の `git status` が、入れ子の submodule の fsmonitor で止まる repo。 */
function blockedRepo(): Fixture {
  const fixture = gitFixture();
  const { root, repo, git, init } = fixture;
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

    const ready = join(root, "nested-ready");
    const monitor = join(root, "nested-fsmonitor.cjs");
    // 到達を記録して待ち続ける。実行器が tree ごと終了させる。残った場合の保険に 90 秒で自ら終わる。
    writeFileSync(
      monitor,
      `require("node:fs").writeFileSync(${JSON.stringify(ready)}, "ready");\nsetTimeout(() => process.exit(1), 90_000);\n`,
    );
    git(
      ["config", "core.fsmonitor", `${shellArgument(process.execPath)} ${shellArgument(monitor)}`],
      nested,
    );
    git(["config", "core.fsmonitorHookVersion", "2"], nested);
    const lockPath = join(repo, ".git", "index.lock");
    if (existsSync(lockPath)) throw new Error("fixture started with a pre-existing index.lock");
    return { ...fixture, ready, lockPath };
  } catch (error) {
    fixture.cleanup();
    throw error;
  }
}

interface Launch {
  command: string;
  args: string[];
}

/** 実 work-guard を起動する登録 (#1909 の後の起動。Git の読み取りは optional lock なし)。 */
function workGuardLaunch(): Launch {
  return { command: process.execPath, args: [...workGuardEntrypoints["consumer command"]] };
}

/** 対照: canary.10 と同じく、GIT_OPTIONAL_LOCKS を付けずに `git status` を起動する。 */
function canary10Launch(fixture: Fixture): Launch {
  return { command: "git", args: ["-C", fixture.repo, "status", "--porcelain"] };
}

function register(fixture: Fixture, launch: Launch, onFailure?: "block"): string {
  const config = join(fixture.root, "launch.json");
  writeFileSync(
    config,
    JSON.stringify({
      ...launch,
      cwd: fixture.repo,
      env: fixture.env,
      input: workGuardInput("foreign.txt"),
    }),
  );
  const wrapper = join(fixture.root, "wrapper.mjs");
  writeFileSync(wrapper, WRAPPER);
  const hook: Record<string, unknown> = {
    type: "command",
    command: `node ${JSON.stringify(slash(wrapper))} ${JSON.stringify(slash(config))}`,
    timeout: REGISTERED_TIMEOUT_S,
  };
  if (onFailure) hook.onFailure = onFailure;
  const settingsPath = join(fixture.root, "settings.json");
  writeFileSync(
    settingsPath,
    `${JSON.stringify({ hooks: { PreToolUse: [{ matcher: MATCHER, hooks: [hook] }] } }, null, 2)}\n`,
  );
  return settingsPath;
}

async function observe(launch: (fixture: Fixture) => Launch, onFailure?: "block") {
  const fixture = blockedRepo();
  try {
    const settingsPath = register(fixture, launch(fixture), onFailure);
    const result = await runHookUnderHostTimeout({
      settingsPath,
      event: "PreToolUse",
      matcher: MATCHER,
      cwd: fixture.repo,
    });
    const reached = existsSync(fixture.ready);
    const lockStayed = existsSync(fixture.lockPath);
    writeFileSync(join(fixture.repo, "retry.txt"), "ordinary post-timeout staging\n");
    const staged = fixture.runGit(["add", "--", "retry.txt"]);
    if (staged.error || staged.status === null) throw new Error("post-timeout git add did not run");
    return {
      verdict: result.verdict,
      timedOut: result.timedOut,
      reached,
      lockStayed,
      addStatus: staged.status,
    };
  } finally {
    fixture.cleanup();
  }
}

describe("Issue #2106: hook の時間切れの後の lock (AC-101 (b))", () => {
  // 凍結 L7 の 014 は CI (Windows) の oracle である。
  if (process.platform === "win32") {
    heavyIt(
      "CANDIDATE-U-HFACC-014: 時間切れの直後に index.lock が残らず git add が通る。対照では lock が残る",
      ["git", CASE_BOUND_MS * 2],
      async () => {
        const fixed = await observe(workGuardLaunch, "block");
        expect(fixed).toEqual({
          verdict: "block",
          timedOut: true,
          reached: true,
          lockStayed: false,
          addStatus: 0,
        });
        // 対照が赤にならなければ、この test は何も立証していない。
        const control = await observe(canary10Launch, "block");
        expect(control.reached).toBe(true);
        expect(control.timedOut).toBe(true);
        expect(control.lockStayed).toBe(true);
        expect(control.addStatus).not.toBe(0);
      },
    );
  }

  heavyIt(
    "CANDIDATE-U-HFACC-016: onFailure の有無のどちらでも、時間切れの後に lock が残らない",
    ["git", CASE_BOUND_MS * 2],
    async () => {
      const blocking = await observe(workGuardLaunch, "block");
      const open = await observe(workGuardLaunch);
      expect(blocking).toEqual({
        verdict: "block",
        timedOut: true,
        reached: true,
        lockStayed: false,
        addStatus: 0,
      });
      expect(open).toEqual({
        verdict: "allow_on_failure",
        timedOut: true,
        reached: true,
        lockStayed: false,
        addStatus: 0,
      });
    },
  );
});
