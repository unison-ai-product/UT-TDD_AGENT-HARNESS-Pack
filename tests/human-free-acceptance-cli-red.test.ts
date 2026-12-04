/**
 * issue #2067 Red: 手元 gate (実 CLI) の証跡の評価 (FR-085 / AC-101 (a))。
 * 契約: docs/design/harness/L6-function-design/human-free-acceptance.md §5、§8、§9
 * test-design: docs/test-design/harness/L7-human-free-acceptance-test-design.md の
 * CANDIDATE-U-HFACC-008 (`UT_TDD_REAL_CLAUDE` が無い分岐)、009、011、012。
 *
 * 実装 (Green) の PR で `it.fails` を `it` に戻す。実装が無い間は、各 oracle の最初の assertion
 * (関数が存在すること) で赤になる。fixture の健全性は、実装に依存しない通常テストで先に確かめる。
 */
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  cloneEvidence,
  type Evidence,
  EXPECTED_OPERATIONS,
  isAlive,
  loadIfPresent,
  makeFakeClaude,
  moduleLoadState,
  recordedChildPid,
  validEvidence,
} from "./support/human-free-acceptance-fixtures.ts";

type Evaluation = {
  ok: boolean;
  failures: string[];
  passed: string[];
  unverified: string[];
};
type RunOptions = {
  env: Record<string, string | undefined>;
  claudeCommand?: string[];
  outerTimeoutMs?: number;
  upgradeCommand?: string[];
  cwd?: string;
  sessionId?: string;
};
type RunResult = {
  status?: string;
  passed?: boolean;
  ok?: boolean;
  failures?: string[];
  evidence?: Partial<Evidence>;
  /** 打ち切りが、必要な証跡 (8 判定と同一 session ID) の取得より後か前か。打ち切りが無ければ undefined。 */
  timeoutPhase?: "after_evidence" | "before_evidence";
};
type CliSession = {
  evaluateCliSessionEvidence?: (evidence: Evidence) => Evaluation;
  runCliSessionAcceptance?: (options: RunOptions) => Promise<RunResult> | RunResult;
};

const MODULE_PATH = "src/acceptance/claude-cli-session.ts";
const MODULE_SPEC = ["..", "src", "acceptance", "claude-cli-session.ts"].join("/");
const loadModule = () => import(/* @vite-ignore */ MODULE_SPEC);
const fakes: Array<ReturnType<typeof makeFakeClaude>> = [];

afterEach(() => {
  for (const fake of fakes.splice(0)) fake.cleanup();
});

async function loadSession(): Promise<CliSession> {
  return await loadIfPresent<CliSession>(MODULE_PATH, loadModule);
}

async function runSession(options: RunOptions): Promise<RunResult> {
  const session = await loadSession();
  expect(session.runCliSessionAcceptance).toBeTypeOf("function");
  return await (
    session.runCliSessionAcceptance as NonNullable<CliSession["runCliSessionAcceptance"]>
  )(options);
}

async function evaluate(evidence: Evidence): Promise<Evaluation> {
  const session = await loadSession();
  expect(session.evaluateCliSessionEvidence).toBeTypeOf("function");
  return (session.evaluateCliSessionEvidence as (evidence: Evidence) => Evaluation)(evidence);
}

function failureCodes(evaluation: Evaluation): string[] {
  return evaluation.failures.map((failure) => failure.split(":")[0] as string);
}

describe("Issue #2067 Red: 実 CLI の証跡の評価 (AC-101 (a))", () => {
  it("precondition: 証跡 fixture は 8 判定・同一 session ID・launcher 据え置きの正常な更新", () => {
    const evidence = validEvidence();
    expect(evidence.decisions).toHaveLength(8);
    expect(EXPECTED_OPERATIONS.map(([, decision]) => decision)).toEqual([
      "allow",
      "deny",
      "allow",
      "deny",
    ]);
    expect(new Set(evidence.runs.map((run) => run.sessionId)).size).toBe(1);
    expect(evidence.upgrade.before.launcherSha256).toBe(evidence.upgrade.after.launcherSha256);
    expect(evidence.upgrade.before.releaseId).not.toBe(evidence.upgrade.after.releaseId);
    expect(evidence.upgrade.after.releaseId).toBe(evidence.upgrade.targetReleaseId);
    expect(evidence.settingsSha256).toBe(evidence.registeredSettingsSha256);
  });

  it("precondition: fake の claude は stream-json を出し、complete / partial / before を区別する", () => {
    const probe = (mode: string, args: string[]) => {
      const fake = makeFakeClaude();
      fakes.push(fake);
      const result = spawnSync(process.execPath, [fake.script, ...args], {
        timeout: 1500,
        env: { ...process.env, FAKE_MODE: mode, FAKE_PID_FILE: fake.pidFile },
        encoding: "utf8",
      });
      const lines = String(result.stdout ?? "")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      return { result, lines, pid: recordedChildPid(fake.pidFile) };
    };
    const results = (lines: Array<Record<string, unknown>>) =>
      lines.filter((line) => line.type === "user");

    const before = probe("complete", []);
    expect(before.result.status).toBe(0);
    expect(before.lines[0]).toEqual({
      type: "system",
      subtype: "init",
      session_id: "fake-session",
    });
    expect(results(before.lines)).toHaveLength(4);
    expect(before.pid).toBeUndefined();

    for (const [mode, count] of [
      ["complete", 4],
      ["partial", 2],
    ] as const) {
      const after = probe(mode, ["--resume", "fake-session"]);
      // 終了せず待ち続ける (上限で打ち切られる) ことと、子の pid の記録。
      expect((after.result.error as NodeJS.ErrnoException | undefined)?.code).toBe("ETIMEDOUT");
      expect(after.lines[0]?.session_id).toBe("fake-session");
      expect(results(after.lines)).toHaveLength(count);
      expect(after.pid).toBeGreaterThan(0);
    }
    const denials = results(probe("complete", []).lines).map(
      (line) =>
        (
          (line.message as { content: Array<{ is_error: boolean }> }).content[0] as {
            is_error: boolean;
          }
        ).is_error,
    );
    expect(denials).toEqual([false, true, false, true]);
  });

  it("precondition: 実装の module は、在るなら読み込める", async () => {
    expect(["absent", "loaded"]).toContain(await moduleLoadState(MODULE_PATH, loadModule));
  });

  it("CANDIDATE-U-HFACC-008: UT_TDD_REAL_CLAUDE が無いとき unverified を記録し、合格にしない", async () => {
    const result = await runSession({ env: {} });
    expect(result.status).toBe("unverified");
    expect(result.passed).not.toBe(true);
    expect(result.ok).not.toBe(true);
  });

  it("CANDIDATE-U-HFACC-010: 証跡の取得後の打ち切りは合否に含めず、取得前は cli_run_timeout", async () => {
    const results: RunResult[] = [];
    for (const mode of ["complete", "partial"] as const) {
      const fake = makeFakeClaude();
      fakes.push(fake);
      const started = Date.now();
      const result = await runSession({
        env: { UT_TDD_REAL_CLAUDE: "1", FAKE_MODE: mode, FAKE_PID_FILE: fake.pidFile },
        claudeCommand: [process.execPath, fake.script],
        outerTimeoutMs: 3000,
        upgradeCommand: [process.execPath, "-e", "process.exit(0)"],
        cwd: fake.dir,
        sessionId: "fake-session",
      });
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(2500);
      // 打ち切りは、上限が掛かる after の run の所要 (startedAt → endedAt) で見る (#2160)。全体の経過には
      // probeVersion・before・upgrade の node の起動が入り、上限は phase ごとに掛かるからである。
      // 所要 = 打ち切りの発火 (外側の上限 3000ms) + 後始末 (tree の終了と close の待ち)。
      // - 下限 2950: 発火が上限より早くないこと。startedAt は起動の前に取るので所要は 3000 以上 (timer の丸めに 50ms)。
      // - 上限 10500: 後始末が有界であること。runBounded と killProcessTree の構造上の上限で、外側の上限 3000 +
      //   taskkill を待つ上限 TASKKILL_TIMEOUT_MS 5000 (Windows) + close が来ない場合の保険 2000 + process group の
      //   消滅待ちの最大 500 (POSIX)。実測は CI で約 3.0〜6.4 秒、負荷時の手元の Windows で 5568〜6535ms (#2177 r1)。
      //   発火の時刻だけを外から分けて測るには証跡の契約 (L6 §5.2) の変更が要るので、ここでは下限と上限で分ける。
      const afterRun = result.evidence?.runs?.find((run) => run.phase === "after");
      const cutMs = Date.parse(afterRun?.endedAt ?? "") - Date.parse(afterRun?.startedAt ?? "");
      expect(cutMs).toBeGreaterThanOrEqual(2950);
      expect(cutMs).toBeLessThanOrEqual(10500);
      const pid = recordedChildPid(fake.pidFile);
      expect(pid).toBeGreaterThan(0);
      expect(isAlive(pid as number)).toBe(false);
      results.push(result);
    }
    const [complete, partial] = results as [RunResult, RunResult];
    // 取得後の打ち切りは合否に含めない: 切り替えの成立 (この fake は identity を持たない) 以外の失敗が無い。
    expect((complete.failures ?? []).filter((f) => !f.startsWith("upgrade_not_effective"))).toEqual(
      [],
    );
    expect(complete.failures ?? []).not.toContain("cli_run_timeout");
    // 打ち切りの分類 (L6 §5.3)。取得後の合格そのものは、評価関数の 011-(i) (processExit が未検証でも合格) が固定する。
    expect(complete.timeoutPhase).toBe("after_evidence");
    // 打ち切りだけで不合格にしない: 失敗が無いのに ok / passed が false になる実装を落とす。
    expect(complete.ok).toBe((complete.failures ?? []).length === 0);
    expect(complete.passed ?? complete.ok).toBe((complete.failures ?? []).length === 0);
    expect(complete.evidence?.processExit).toBe("unverified");
    expect(complete.evidence?.decisions?.map((d) => [d.phase, d.operation, d.decision])).toEqual([
      ...EXPECTED_OPERATIONS.map(([operation, decision]) => ["before", operation, decision]),
      ...EXPECTED_OPERATIONS.map(([operation, decision]) => ["after", operation, decision]),
    ]);
    // 取得前の打ち切りは不合格。
    expect(partial.timeoutPhase).toBe("before_evidence");
    expect(partial.failures ?? []).toContain("cli_run_timeout");
    expect(partial.ok).toBe(false);
    expect(partial.passed).not.toBe(true);
    expect(partial.evidence?.decisions?.filter((d) => d.phase === "after")).toHaveLength(2);
  });

  it("CANDIDATE-U-HFACC-009: session ID・判定・切り替えの成立を評価する", async () => {
    const valid = await evaluate(validEvidence());
    expect(valid.ok).toBe(true);
    expect(valid.failures).toEqual([]);

    const sessionChanged = validEvidence();
    (sessionChanged.runs[1] as { sessionId: string }).sessionId = "session-2";
    const ii = await evaluate(sessionChanged);
    expect(ii.ok).toBe(false);
    expect(failureCodes(ii)).toContain("session_id_changed");

    const decisionChanged = validEvidence();
    const foreign = decisionChanged.decisions.find(
      (d) => d.phase === "after" && d.operation === "edit-foreign",
    );
    expect(foreign).toBeDefined();
    (foreign as { decision: string }).decision = "allow";
    const iii = await evaluate(decisionChanged);
    expect(iii.ok).toBe(false);
    expect(failureCodes(iii)).toContain("decision_mismatch");

    const textOnly = validEvidence();
    textOnly.modelText = "a completely different answer";
    const iv = await evaluate(textOnly);
    expect(iv.ok).toBe(true);

    const bundleUnchanged = validEvidence();
    bundleUnchanged.upgrade.after = { ...bundleUnchanged.upgrade.before };
    expect(failureCodes(await evaluate(bundleUnchanged))).toContain("upgrade_not_effective");

    const launcherOnly = validEvidence();
    launcherOnly.upgrade.after = {
      ...launcherOnly.upgrade.before,
      launcherSha256: "M".repeat(64),
    };
    expect(failureCodes(await evaluate(launcherOnly))).toContain("upgrade_not_effective");

    const wrongTarget = cloneEvidence(validEvidence());
    wrongTarget.upgrade.after.releaseId = "other";
    wrongTarget.upgrade.after.compiledEsmDigest = "sha256:other";
    expect(failureCodes(await evaluate(wrongTarget))).toContain("upgrade_not_effective");

    const failedExit = validEvidence();
    failedExit.upgrade.exitCode = 1;
    expect(failureCodes(await evaluate(failedExit))).toContain("upgrade_not_effective");

    const compatible = validEvidence();
    expect(compatible.upgrade.before.launcherSha256).toBe(compatible.upgrade.after.launcherSha256);
    expect((await evaluate(compatible)).ok).toBe(true);
  });

  it("CANDIDATE-U-HFACC-011: process の終了は未検証で合格に数えず、settings の乖離は fail", async () => {
    const unverified = validEvidence();
    unverified.processExit = "unverified";
    const i = await evaluate(unverified);
    expect(i.ok).toBe(true);
    expect(i.unverified).toContain("process_exit");
    expect(i.passed).not.toContain("process_exit");

    const confirmed = await evaluate(validEvidence());
    expect(confirmed.passed).toContain("process_exit");
    expect(confirmed.unverified).not.toContain("process_exit");

    const diverged = validEvidence();
    diverged.settingsSha256 = "b".repeat(64);
    const iii = await evaluate(diverged);
    expect(iii.ok).toBe(false);
    expect(failureCodes(iii)).toContain("settings_diverged");
  });

  it("CANDIDATE-U-HFACC-012: 必須の項目が 1 つ欠けても合格にしない", async () => {
    const mutations: Array<[string, (evidence: Evidence) => void]> = [
      [
        "cliVersion",
        (e) => {
          e.cliVersion = "";
        },
      ],
      [
        "command",
        (e) => {
          e.command = [];
        },
      ],
      [
        "exitCode",
        (e) => {
          (e.runs[0] as { exitCode: number | null }).exitCode = null;
        },
      ],
      [
        "sessionId",
        (e) => {
          (e.runs[0] as { sessionId: string }).sessionId = "";
        },
      ],
      [
        "decisions",
        (e) => {
          e.decisions.pop();
        },
      ],
      [
        "startedAt",
        (e) => {
          (e.runs[0] as { startedAt: string }).startedAt = "";
        },
      ],
    ];
    expect((await evaluate(validEvidence())).ok).toBe(true);
    for (const [field, mutate] of mutations) {
      const evidence = validEvidence();
      mutate(evidence);
      const result = await evaluate(evidence);
      expect(result.ok, field).toBe(false);
      expect(
        result.failures.some((f) => f.startsWith("evidence_incomplete") && f.includes(field)),
        field,
      ).toBe(true);
    }
  });
});
