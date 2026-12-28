import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { GuiCodexModelPorts } from "../src/runtime/codex-model/gui-lookup.ts";
import { runCodexLaneNotice } from "../src/runtime/codex-model/lane-notice.ts";
import { resolveGuiCodexCommand } from "../src/runtime/codex-model/node-ports.ts";
import { createCodexModelRecordStore } from "../src/runtime/codex-model/record-store.ts";
import type { CodexModelSeries } from "../src/shared/codex-model-series.ts";
import {
  check,
  GUI_ROOT,
  LATEST,
  PROMPT_HOOK,
  REPO,
  sessionMeta,
  spawnInput,
  temporaryDirectory,
  turnContext,
} from "./support/codex-gui-lane.ts";
import {
  bundledOutput,
  type CodexSandbox,
  createCodexSandbox,
  DAY_MS,
  HOUR_MS,
  LIST_A,
  LIST_B,
  memoryPorts,
  NOW,
  refreshedOutput,
} from "./support/codex-model-fixture.ts";
import { ensureTrackedProjectIdentity } from "./support/project-identity-fixture.ts";

describe("hook の command を通した検査 (Issue #2939)", () => {
  let box: CodexSandbox;
  let engine: string;
  const recordDirectory = () => join(box.repo, ".git", "ut-tdd-runtime", "codex-models");
  const seed = (route: "gui" | "cli", series: CodexModelSeries, model: string, ageMs: number) => {
    const at = new Date(Date.now() - ageMs).toISOString();
    createCodexModelRecordStore(recordDirectory(), route).write(series, {
      model,
      retirementAt: null,
      fetchedAt: at,
      resolvedAt: at,
    });
  };
  const reset = () => {
    for (const path of [
      recordDirectory(),
      join(box.repo, ".ut-tdd", "state", "codex-lane-notice"),
      join(box.codexHome, "calls.jsonl"),
      join(box.codexHome, "models_cache.json"),
    ]) {
      rmSync(path, { recursive: true, force: true });
    }
  };
  const runScript = (script: string, args: string[], input: string) =>
    spawnSync(process.execPath, [join(REPO, script), ...args], {
      cwd: box.repo,
      env: box.env,
      input,
      encoding: "utf8",
      windowsHide: true,
    });
  const run = (args: string[], input: unknown) =>
    runScript("src/cli.ts", args, JSON.stringify(input));
  const prompt = (input: unknown) => runScript(PROMPT_HOOK, [], JSON.stringify(input));
  const spawnAgent = (model?: string, effort?: string) =>
    run(["hook", "agent-guard"], spawnInput(model, effort));
  const transcript = (name: string, text: string): string => {
    const path = join(box.root, name);
    writeFileSync(path, text, "utf8");
    return path;
  };
  const lane = (sessionId: string, transcriptPath: string, model = "gpt-6.3-astra") => ({
    session_id: sessionId,
    transcript_path: transcriptPath,
    model,
  });

  beforeAll(() => {
    box = createCodexSandbox((repo) => ensureTrackedProjectIdentity(repo));
    box.installGuiEngine("26.9.1-fixture");
    engine = box.installGuiEngine("26.10.2-fixture");
  }, 120_000);
  afterAll(() => box?.dispose(), 120_000);

  it("CANDIDATE-U-CXGUI-002: 最新の Luna は effort によらず通る", () => {
    reset();
    seed("gui", "luna", LATEST.luna, 0);
    for (const effort of [undefined, "medium", "high"]) {
      const result = spawnAgent(LATEST.luna, effort);
      expect(result.status, result.stderr).toBe(0);
    }
    expect(box.calls()).toEqual([]);
  }, 120_000);

  it("CANDIDATE-U-CXGUI-003: 古い世代は、同じ系列の最新を示して拒否する", () => {
    reset();
    seed("gui", "luna", LATEST.luna, 0);
    seed("gui", "sol", LATEST.sol, 0);
    for (const [old, latest, other] of [
      ["gpt-5.6-luna", LATEST.luna, LATEST.sol],
      ["gpt-6.1-sol", LATEST.sol, LATEST.luna],
    ] as const) {
      const result = spawnAgent(old);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(latest);
      expect(result.stderr).toContain("fork_turns");
      expect(result.stderr).not.toContain(other);
    }
  }, 120_000);

  it("CANDIDATE-U-CXGUI-006: 取得が時間切れでも、7 日以内の記録と比べて続ける", () => {
    reset();
    box.setEngine({ sleepMs: 60_000 });
    seed("gui", "luna", LATEST.luna, 3 * DAY_MS);
    const allowed = spawnAgent(LATEST.luna);
    expect(allowed.status, allowed.stderr).toBe(0);
    expect(allowed.stderr).toContain("72 時間前");
    expect(spawnAgent("gpt-5.6-luna").status).toBe(2);
  }, 180_000);

  it("CANDIDATE-U-CXGUI-013: 比べるものが無ければ、最新の ID でも拒否する", () => {
    for (const stub of [
      { exitCode: 1, refreshed: true, models: LIST_A },
      { refreshed: false, models: LIST_B },
    ]) {
      reset();
      box.setEngine(stub);
      for (const model of ["gpt-5.6-luna", LATEST.luna]) {
        const result = spawnAgent(model);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("codex_model_list_unavailable");
        expect(result.stderr).toContain("ログイン");
      }
    }
    for (const output of [undefined, bundledOutput(LIST_B)]) {
      expect(check(LATEST.luna, memoryPorts({ outputs: [output] })).code).toBe(2);
    }
    box.setEngine({ refreshed: true, models: LIST_A });
    const recovered = spawnAgent(LATEST.luna);
    expect(recovered.status, recovered.stderr).toBe(0);
  }, 180_000);

  it("CANDIDATE-U-CXGUI-012: 既定を知らせ、設定は書き換えず、最も新しい同梱の engine を使う", () => {
    reset();
    box.setEngine({ refreshed: true, models: LIST_A });
    const configPath = join(box.codexHome, "config.toml");
    const config =
      'model = "gpt-6.2-astra"\nmodel_reasoning_effort = "low"\n\n[profiles.x]\nmodel = "gpt-6.1-sol"\n';
    writeFileSync(configPath, config, "utf8");
    const path = transcript("defaults.jsonl", sessionMeta(GUI_ROOT) + turnContext("medium"));
    const started = run(["session", "start"], lane("defaults", path));
    expect(started.status, started.stderr).toBe(0);
    expect(started.stdout).toContain("新しい thread の既定のモデルは古い世代の gpt-6.2-astra");
    expect(started.stdout).toContain("新しい thread の既定の effort は low");
    expect(started.stdout).not.toContain("gpt-6.1-sol");
    expect(readFileSync(configPath, "utf8")).toBe(config);
    expect(resolveGuiCodexCommand(box.env)).toBe(engine);
    expect(box.calls()).toHaveLength(1);
    // 1 時間以内の記録があれば取得しない。
    const again = run(["session", "start"], lane("defaults-2", path));
    expect(again.stdout).toContain(LATEST.sol);
    expect(box.calls()).toHaveLength(1);
    rmSync(configPath);
  }, 180_000);

  it("CANDIDATE-U-CXGUI-011: 失敗と大きな transcript でも止まらない", () => {
    reset();
    box.setEngine({ exitCode: 1 });
    const path = transcript("failure.jsonl", sessionMeta(GUI_ROOT) + turnContext("medium"));
    const failed = prompt(lane("failure", path));
    expect(failed.status, failed.stderr).toBe(0);
    expect(failed.stdout).toContain("最新を確かめられません");
    expect(failed.stdout).toContain("起動は拒否されることがあります");
    expect(failed.stdout).not.toMatch(/gpt-\d/);
    const absent = prompt(lane("absent", join(box.root, "missing.jsonl")));
    expect(absent.status, absent.stderr).toBe(0);
    expect(absent.stdout).not.toContain("effort は");
    const filler = `${JSON.stringify({ type: "event_msg", payload: "x".repeat(1000) })}\n`;
    const large = transcript(
      "large.jsonl",
      sessionMeta(GUI_ROOT) + turnContext("low") + filler.repeat(10_000),
    );
    const big = prompt(lane("large", large));
    expect(big.status, big.stderr).toBe(0);
    expect(big.stdout).toContain("[ut-tdd codex-lane]");
    expect(big.stdout).not.toContain("effort は");
  }, 180_000);

  it("CANDIDATE-U-CXGUI-011: cache を読めないときは取得の失敗として扱い、記録で続ける", () => {
    reset();
    box.setEngine({ refreshed: false, models: LIST_A });
    // 存在の確認は通り、読み取りだけが例外になる形。
    mkdirSync(join(box.codexHome, "models_cache.json"));
    for (const series of ["astra", "sol", "terra", "luna"] as const) {
      seed("gui", series, LATEST[series], 3 * DAY_MS);
    }
    const allowed = spawnAgent(LATEST.luna);
    expect(allowed.status, allowed.stderr).toBe(0);
    expect(allowed.stderr).toContain("72 時間前");
    const path = transcript("unreadable.jsonl", sessionMeta(GUI_ROOT) + turnContext("medium"));
    const notice = prompt(lane("unreadable", path));
    expect(notice.status, notice.stderr).toBe(0);
    expect(notice.stdout).toContain("codex_model_list_unavailable");
    expect(notice.stdout).toContain(LATEST.luna);
    // 失敗が記録され、直後の prompt では取得し直さない。
    const calls = box.calls().length;
    expect(prompt(lane("unreadable-2", path)).stdout).toContain("codex_model_list_unavailable");
    expect(box.calls()).toHaveLength(calls);
  }, 180_000);

  it("CANDIDATE-U-CXGUI-009: 専用の入口は、同じ session では内容が変わったときだけ出す", () => {
    reset();
    box.setEngine({ refreshed: true, models: LIST_A });
    const path = transcript("sequence.jsonl", sessionMeta(GUI_ROOT) + turnContext("medium"));
    const next = () => {
      const result = prompt(lane("sequence", path));
      expect(result.status, result.stderr).toBe(0);
      return result.stdout;
    };
    expect(next()).toContain(`astra=${LATEST.astra}`);
    expect(next()).toBe("");
    expect(box.calls()).toHaveLength(1);
    // 記録が 1 時間より古くなり、一覧に新しい世代が出る。新しい記録は古い記録で上書きできないので、先に消す。
    rmSync(recordDirectory(), { recursive: true });
    seed("gui", "astra", LATEST.astra, 2 * HOUR_MS);
    const newer = "gpt-6.4-astra";
    box.setEngine({ refreshed: true, models: [{ slug: newer, visibility: "list" }, ...LIST_A] });
    const changed = next();
    expect(changed).toContain(`astra=${newer}`);
    expect(changed).toContain(`古い世代の ${LATEST.astra}`);
    expect(next()).toBe("");
    expect(box.calls()).toHaveLength(2);
  }, 180_000);

  it("CANDIDATE-U-CXGUI-011: 読めない標準入力と処理の例外でも、入力を止めず何も出さない", () => {
    reset();
    const quiet = (result: ReturnType<typeof runScript>, label: string) => {
      expect(result.status, label + result.stderr).toBe(0);
      expect(result.stdout, label).toBe("");
    };
    for (const text of ["", "{", "null", "[]", '{"transcript_path":1}']) {
      quiet(runScript(PROMPT_HOOK, [], text), text);
    }
    // session_id が文字列でないと、対象の thread の知らせを作る途中で例外になる。
    const path = transcript("broken.jsonl", sessionMeta(GUI_ROOT) + turnContext("medium"));
    const broken = prompt({ ...lane("broken", path), session_id: { broken: true } });
    quiet(broken, "例外");
    expect(broken.stderr).toContain("codex-lane-notice: skipped");
  }, 180_000);

  it("CANDIDATE-U-CXGUI-015: SessionStart が 1 回の取得で 4 系列の記録を作る", () => {
    reset();
    box.setEngine({ refreshed: true, models: LIST_A });
    const path = transcript("prepare.jsonl", sessionMeta(GUI_ROOT) + turnContext("medium"));
    expect(run(["session", "start"], lane("prepare", path)).status).toBe(0);
    expect(box.calls()).toHaveLength(1);
    for (const series of Object.keys(LATEST)) {
      expect(existsSync(join(recordDirectory(), "gui", `${series}.json`)), series).toBe(true);
    }
    box.setEngine({ exitCode: 1 });
    const allowed = spawnAgent(LATEST.luna);
    expect(allowed.status, allowed.stderr).toBe(0);
    expect(box.calls()).toHaveLength(1);
  }, 180_000);

  it("CANDIDATE-U-CXGUI-015: 取得に失敗したら 5 分待ち、次の prompt で記録を作る", () => {
    const directory = temporaryDirectory();
    const transcriptPath = join(directory, "rollout.jsonl");
    mkdirSync(directory, { recursive: true });
    writeFileSync(transcriptPath, sessionMeta(GUI_ROOT) + turnContext("medium"), "utf8");
    let clock = NOW.getTime();
    const records = memoryPorts({ now: () => new Date(clock) });
    let available = false;
    let fetched = 0;
    const ports: GuiCodexModelPorts = {
      ...records,
      fetchList: () => {
        fetched += 1;
        return available ? refreshedOutput(LIST_A, new Date(clock)) : undefined;
      },
    };
    const event = (name: "SessionStart" | "UserPromptSubmit") =>
      runCodexLaneNotice({
        event: name,
        sessionId: "s1",
        transcriptPath,
        model: "gpt-6.3-astra",
        stateDir: join(directory, "state"),
        configPath: join(directory, "config.toml"),
        ports,
      });
    expect(event("SessionStart")).toContain("ログイン");
    available = true;
    clock += 5 * 60_000 - 1;
    expect(event("UserPromptSubmit")).toBe("");
    expect(fetched).toBe(1);
    clock += 1;
    expect(event("UserPromptSubmit")).toContain(LATEST.luna);
    expect(fetched).toBe(2);
    expect(Object.keys(records.gui).sort()).toEqual(["astra", "luna", "sol", "terra"]);
  });
});
