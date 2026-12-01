/**
 * issue #2067 Red: hook を登録どおりの timeout で起動する決定的な実行器 (FR-085 / AC-101 (b))。
 * 契約: docs/design/harness/L6-function-design/human-free-acceptance.md §6、§9
 * test-design: docs/test-design/harness/L7-human-free-acceptance-test-design.md の
 * CANDIDATE-U-HFACC-013、015、016、018 (settings の bytes の部分)。
 *
 * 実装 (Green) の PR で `it.fails` を `it` に戻す。実装が無い間は、各 oracle の最初の assertion
 * (関数が存在すること) で赤になる。fixture の健全性は、実装に依存しない通常テストで先に確かめる。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type HookFixture,
  isAlive,
  loadIfPresent,
  makeHookFixture,
  moduleLoadState,
  probeWrapper,
  recordedChildPid,
} from "./support/human-free-acceptance-fixtures.ts";

type Verdict = {
  verdict: "block" | "allow_on_failure" | "allow";
  timedOut: boolean;
  elapsedMs: number;
};
type Runner = {
  runHookUnderHostTimeout?: (options: {
    settingsPath: string;
    event: string;
    matcher: string;
    cwd: string;
  }) => Promise<Verdict> | Verdict;
};

const MODULE_PATH = "src/acceptance/hook-host-runner.ts";
const MODULE_SPEC = ["..", "src", "acceptance", "hook-host-runner.ts"].join("/");
const loadModule = () => import(/* @vite-ignore */ MODULE_SPEC);
const fixtures: HookFixture[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

function fixtureRepo(input: { timeout: number; onFailure?: "block" }): HookFixture {
  const fixture = makeHookFixture(input);
  fixtures.push(fixture);
  execFileSync("git", ["init", "-q"], { cwd: fixture.root });
  return fixture;
}

async function run(fixture: HookFixture): Promise<Verdict> {
  const runner = await loadIfPresent<Runner>(MODULE_PATH, loadModule);
  expect(runner.runHookUnderHostTimeout).toBeTypeOf("function");
  return await (runner.runHookUnderHostTimeout as NonNullable<Runner["runHookUnderHostTimeout"]>)({
    settingsPath: fixture.settingsPath,
    event: "PreToolUse",
    matcher: "Agent|Task",
    cwd: fixture.root,
  });
}

function lockPresent(fixture: HookFixture): boolean {
  return existsSync(join(fixture.root, ".git", "index.lock"));
}

describe("Issue #2067 Red: hook の timeout の実行器 (AC-101 (b))", () => {
  it("precondition: wrapper は 10 秒待ち、子の pid を記録する (実装に依存しない)", () => {
    const fixture = fixtureRepo({ timeout: 2, onFailure: "block" });
    const probe = probeWrapper(fixture, 1500);
    expect(probe.exitedEarly).toBe(false);
    expect(probe.pid).toBeGreaterThan(0);
    const settings = JSON.parse(readFileSync(fixture.settingsPath, "utf8")) as {
      hooks: { PreToolUse: Array<{ hooks: Array<{ timeout: number; onFailure?: string }> }> };
    };
    expect(settings.hooks.PreToolUse[0]?.hooks[0]).toMatchObject({
      timeout: 2,
      onFailure: "block",
    });
    expect(lockPresent(fixture)).toBe(false);
  });

  it("precondition: 実装の module は、在るなら読み込める", async () => {
    expect(["absent", "loaded"]).toContain(await moduleLoadState(MODULE_PATH, loadModule));
  });

  it.fails("CANDIDATE-U-HFACC-013: 登録の timeout で終了し、判定は block で、子が残らない", async () => {
    const fixture = fixtureRepo({ timeout: 2, onFailure: "block" });
    const result = await run(fixture);
    expect(result.timedOut).toBe(true);
    expect(result.verdict).toBe("block");
    expect(result.elapsedMs).toBeGreaterThanOrEqual(500);
    expect(result.elapsedMs).toBeLessThanOrEqual(3500);
    const pid = recordedChildPid(fixture.pidFile);
    expect(pid).toBeGreaterThan(0);
    expect(isAlive(pid as number)).toBe(false);
  });

  it.fails("CANDIDATE-U-HFACC-015: 終了の時刻は登録の timeout の値に従う", async () => {
    const two = fixtureRepo({ timeout: 2, onFailure: "block" });
    const three = fixtureRepo({ timeout: 3, onFailure: "block" });
    const a = await run(two);
    const b = await run(three);
    expect(a.elapsedMs).toBeGreaterThanOrEqual(500);
    expect(a.elapsedMs).toBeLessThanOrEqual(3500);
    expect(b.elapsedMs).toBeGreaterThanOrEqual(1500);
    expect(b.elapsedMs).toBeLessThanOrEqual(4500);
    expect(b.elapsedMs - a.elapsedMs).toBeGreaterThanOrEqual(500);
  });

  // 凍結 L7 の 016 の「どちらも lock が残らない」は、実 work-guard と git status を起動する 014 の
  // fixture (canary.11 #1909 の Green に依存) が要るため、ここでは登録しない (未検証)。
  it.fails("CANDIDATE-U-HFACC-016: 判定は onFailure から導く", async () => {
    const blocking = fixtureRepo({ timeout: 2, onFailure: "block" });
    const open = fixtureRepo({ timeout: 2 });
    const a = await run(blocking);
    const b = await run(open);
    expect(a.verdict).toBe("block");
    expect(b.verdict).toBe("allow_on_failure");
    for (const [fixture, result] of [
      [blocking, a],
      [open, b],
    ] as const) {
      expect(result.elapsedMs).toBeGreaterThanOrEqual(500);
      expect(result.elapsedMs).toBeLessThanOrEqual(3500);
      const pid = recordedChildPid(fixture.pidFile);
      expect(pid).toBeGreaterThan(0);
      expect(isAlive(pid as number)).toBe(false);
    }
  });

  it.fails("CANDIDATE-U-HFACC-018: 実行器は fixture の settings と hook の script を書き換えない", async () => {
    const fixture = fixtureRepo({ timeout: 2, onFailure: "block" });
    const wrapper = join(fixture.root, "wrapper.mjs");
    const before = [readFileSync(fixture.settingsPath), readFileSync(wrapper)];
    await run(fixture);
    const after = [readFileSync(fixture.settingsPath), readFileSync(wrapper)];
    expect(Buffer.compare(before[0] as Buffer, after[0] as Buffer)).toBe(0);
    expect(Buffer.compare(before[1] as Buffer, after[1] as Buffer)).toBe(0);
  });
});
