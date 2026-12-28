import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeCodexHookAdapter } from "../src/lint/codex-hook-adapter.ts";
import { codexCommandString } from "../src/lint/hook-invocation.ts";
import { evaluateAgentGuard } from "../src/runtime/agent-guard.ts";
import {
  createGuiCodexModelLookup,
  type GuiCodexModelPorts,
} from "../src/runtime/codex-model/gui-lookup.ts";
import {
  buildCodexLaneNotice,
  isCodexGuiRootTranscript,
  runCodexLaneNotice,
} from "../src/runtime/codex-model/lane-notice.ts";
import {
  CODEX_SPAWN_CHECK_LIMIT_MS,
  checkCodexSpawn,
} from "../src/runtime/codex-model/spawn-check.ts";
import { BUILTIN_GITHUB_TEMPLATES } from "../src/setup/templates.ts";
import {
  check,
  freshRecords,
  GUI_ROOT,
  LATEST,
  MATCHER,
  PROMPT_HOOK,
  REPO,
  resolved,
  sessionMeta,
  temporaryDirectory,
  turnContext,
} from "./support/codex-gui-lane.ts";
import {
  bundledOutput,
  DAY_MS,
  HOUR_MS,
  LIST_A,
  memoryPorts,
  NOW,
  recordOf,
  refreshedOutput,
} from "./support/codex-model-fixture.ts";

describe("Codex GUI lane の subagent の検査 (Issue #2939)", () => {
  it("CANDIDATE-U-CXGUI-001: matcher は実際の tool_name に一致する", () => {
    const own = readFileSync(join(REPO, ".codex", "hooks.json"), "utf8");
    const mirror = readFileSync(join(REPO, "docs/templates/adapter/.codex/hooks.json"), "utf8");
    for (const text of [own, mirror, BUILTIN_GITHUB_TEMPLATES["adapter/.codex/hooks.json"] ?? ""]) {
      const hooks = (JSON.parse(text) as { hooks: { PreToolUse: Array<{ matcher: string }> } })
        .hooks;
      expect(hooks.PreToolUse.map((entry) => entry.matcher)).toContain(MATCHER);
      for (const name of ["collaborationspawn_agent", "spawn_agent", "spawn_agents_on_csv"]) {
        expect(new RegExp(`^(?:${MATCHER})$`).test(name)).toBe(true);
      }
      expect(analyzeCodexHookAdapter({ codexHooksJson: text }).ok).toBe(true);
      const old = text.replace(MATCHER, "spawn_agent|spawn_agents_on_csv");
      expect(analyzeCodexHookAdapter({ codexHooksJson: old }).violations).toEqual([
        { hook: "agent-guard", reason: "missing_hook" },
      ]);
    }
    // 配布先の UserPromptSubmit は U-CGENI-010 と CANDIDATE-U-HOOKBUDGET-003 が 0 件に固定している。
    const prompt = (
      JSON.parse(own) as {
        hooks: { UserPromptSubmit: Array<{ hooks: Array<{ command: string }> }> };
      }
    ).hooks.UserPromptSubmit;
    expect(prompt.flatMap((entry) => entry.hooks.map((hook) => hook.command))).toEqual([
      codexCommandString([PROMPT_HOOK]),
    ]);
    expect(existsSync(join(REPO, PROMPT_HOOK))).toBe(true);
  });

  it("CANDIDATE-U-CXGUI-004: 指定なしと未知は拒否し、指定なしには Luna の最新を返す", () => {
    const ports = memoryPorts({ gui: freshRecords() });
    for (const model of [undefined, "", "  "]) {
      const decision = check(model, ports);
      expect(decision.code).toBe(2);
      expect(decision.message).toContain(LATEST.luna);
      expect(decision.message).toContain('fork_turns: "none"');
    }
    for (const model of ["gpt-reserve", "luna", "sonnet", "gpt-6-toString"]) {
      expect(check(model, ports).code, model).toBe(2);
      // guard を通しても同じ。Claude の型と model を渡した spawn_agent は通らない。
      const input = { tool_name: "spawn_agent", tool_input: { subagent_type: "Plan", model } };
      const codexSpawn = (toolInput: { model?: string } | null | undefined) =>
        checkCodexSpawn(toolInput, () => ports);
      const decision = evaluateAgentGuard(input, { allowRaw: false, codexSpawn });
      expect(decision.code, model).toBe(2);
      expect(decision.message, model).toContain(
        `model=${model} は Codex の世代付き ID ではありません`,
      );
    }
    expect(checkCodexSpawn(null, () => ports).code).toBe(2);
    expect(ports.calls.fetch).toBe(0);
  });

  it("CANDIDATE-U-CXGUI-005: 記録より新しい ID は、一覧を 1 回だけ取得し直して決める", () => {
    const newer = "gpt-6.2-luna";
    const run = (output: Parameters<typeof memoryPorts>[0]["outputs"]) => {
      const ports = memoryPorts({ outputs: output, gui: freshRecords() });
      const decision = check(newer, ports);
      expect(ports.calls.fetch).toBe(1);
      return decision;
    };
    expect(run([refreshedOutput([{ slug: newer, visibility: "list" }, ...LIST_A])])).toEqual({
      code: 0,
    });
    const hidden = run([refreshedOutput([{ slug: newer, visibility: "hide" }, ...LIST_A])]);
    expect(hidden.code).toBe(2);
    expect(hidden.message).toContain(LATEST.luna);
    const unknown = run([undefined]);
    expect(unknown.code).toBe(0);
    expect(unknown.message).toContain("WARN");
  });

  it("CANDIDATE-U-CXGUI-006: 未確認の一覧で選んだ新しい ID を、確かめた ID として書かない", () => {
    const newer = "gpt-6.2-luna";
    const ports = memoryPorts({
      outputs: [bundledOutput([...LIST_A, { slug: newer, visibility: "list" }])],
      gui: freshRecords(3 * DAY_MS),
    });
    const decision = check(newer, ports);
    expect(decision.code).toBe(0);
    expect(decision.message).toContain("一覧を最後に確かめたのは 72 時間前");
    expect(decision.message).toContain(`${newer} (最新かは未確認)`);
    expect(decision.message).not.toContain(`72 時間前 (${newer})`);
  });

  it("CANDIDATE-U-CXGUI-007: Claude の道具と spawn_agents_on_csv の判定は変わらない", () => {
    const codexSpawn = () => {
      throw new Error("Codex の規則を Claude の道具に当ててはならない");
    };
    for (const tool_name of ["Agent", "Task", "spawn_agents_on_csv"]) {
      const run = (tool_input: Record<string, string>) =>
        evaluateAgentGuard({ tool_name, tool_input }, { allowRaw: false, codexSpawn }).code;
      expect(run({ subagent_type: "Explore", model: "sonnet" })).toBe(0);
      expect(run({ subagent_type: "Explore" })).toBe(2);
      expect(run({ subagent_type: "custom", model: "sonnet" })).toBe(2);
      expect(run({ subagent_type: "Explore", model: "fable" })).toBe(2);
      expect(run({ subagent_type: "Explore", model: LATEST.luna })).toBe(2);
    }
    for (const tool_name of ["collaborationspawn_agent", "spawn_agent"]) {
      const input = { tool_name, tool_input: { model: LATEST.luna } };
      expect(evaluateAgentGuard(input, { allowRaw: false }).code).toBe(2);
      expect(
        evaluateAgentGuard(input, { allowRaw: false, codexSpawn: () => ({ code: 0 }) }).code,
      ).toBe(0);
      expect(
        evaluateAgentGuard(input, {
          allowRaw: true,
          codexSpawn: () => ({ code: 2, message: "x" }),
        }),
      ).toMatchObject({ code: 0, bypassed: true });
    }
  });

  it("CANDIDATE-U-CXGUI-014: 系列の削除・提供終了・期限切れは、理由と直し方を返して拒否する", () => {
    const past = new Date(NOW.getTime() - 1).toISOString();
    const deniedWith = (reason: string, ports: GuiCodexModelPorts, remedy: string) => {
      for (const model of [LATEST.luna, "gpt-5.6-luna"]) {
        const decision = check(model, ports);
        expect(decision.code, `${reason}/${model}`).toBe(2);
        expect(decision.message).toContain(reason);
        expect(decision.message).toContain(remedy);
      }
    };
    const removed = memoryPorts({
      outputs: [refreshedOutput(LIST_A.filter((entry) => !entry.slug.endsWith("-luna")))],
      gui: { luna: recordOf(LATEST.luna, 2 * HOUR_MS) },
    });
    // 1 回目は最新の一覧、2 回目以降は取得できない状態になる。
    deniedWith("codex_model_series_not_listed", removed, "control lane");
    deniedWith("codex_model_series_not_listed", removed, "役割の割当");
    deniedWith(
      "codex_model_latest_unavailable",
      memoryPorts({ gui: { luna: recordOf(LATEST.luna, 0, past) } }),
      "取得し直せれば",
    );
    deniedWith(
      "codex_model_record_expired",
      memoryPorts({ gui: { luna: recordOf(LATEST.luna, 7 * DAY_MS + 1) } }),
      "ログイン",
    );
  });

  it("CANDIDATE-U-CXGUI-016: CLI の記録・汚染・例外・時間切れ", () => {
    // (a) GUI の記録が無いときだけ CLI の記録と比べ、GUI の記録としては保存しない。
    const fromCli = memoryPorts({ cli: { luna: recordOf(LATEST.luna, DAY_MS) } });
    expect(check(LATEST.luna, fromCli)).toMatchObject({ code: 0 });
    expect(check(LATEST.luna, fromCli).message).toContain("24 時間前");
    expect(check("gpt-5.6-luna", fromCli).code).toBe(2);
    expect(fromCli.gui).toEqual({});
    // (b) 両方あるなら GUI を使う。
    const both = memoryPorts({
      gui: { luna: recordOf(LATEST.luna, DAY_MS) },
      cli: { luna: recordOf("gpt-7-luna", 0) },
    });
    expect(check(LATEST.luna, both).code).toBe(0);
    // (c) 指定された ID は記録を変えない。
    const polluted = memoryPorts({ gui: freshRecords(DAY_MS) });
    const before = structuredClone(polluted.gui);
    check("gpt-9-luna", polluted);
    expect(polluted.gui).toEqual(before);
    expect(check(LATEST.luna, polluted).code).toBe(0);
    // (d) 記録の読み取りの例外は「記録なし」。比べるものが無ければ拒否する。
    const throwing = {
      ...memoryPorts({}),
      readRecord: () => {
        throw new Error("EIO");
      },
    };
    expect(check(LATEST.luna, throwing).code).toBe(2);
    expect(
      checkCodexSpawn({ model: LATEST.luna }, () => {
        throw new Error("no ports");
      }).code,
    ).toBe(2);
    // (e) 内部の制限時間は hook の 60 秒より短く、超えたら最新でも拒否する。
    let clock = NOW.getTime();
    const slow: GuiCodexModelPorts = {
      ...memoryPorts({ now: () => new Date(clock) }),
      fetchList: () => {
        clock += CODEX_SPAWN_CHECK_LIMIT_MS + 1;
        return refreshedOutput(LIST_A, new Date(clock));
      },
    };
    expect(CODEX_SPAWN_CHECK_LIMIT_MS).toBeLessThan(60_000);
    expect(check(LATEST.luna, slow).code).toBe(2);
  });
});

describe("Codex GUI lane への知らせ (Issue #2939)", () => {
  it("CANDIDATE-U-CXGUI-008: 旧世代と基準外の effort だけを知らせ、系列の選び方は問わない", () => {
    const notice = (model: string, effort: string) =>
      buildCodexLaneNotice({ root: { model, effort }, latest: resolved() }) ?? "";
    const older = notice("gpt-6.2-astra", "medium");
    expect(older).toContain("gpt-6.2-astra");
    expect(older).toContain("最新は gpt-6.3-astra");
    expect(older).toContain("選択欄");
    expect(older).toContain("PO に 1 回");
    const effort = notice("gpt-6.3-astra", "low");
    expect(effort).toContain("effort は low");
    expect(effort).not.toContain("古い世代");
    const clean = notice("gpt-6.3-astra", "medium");
    for (const model of Object.values(LATEST)) expect(clean).toContain(model);
    expect(clean).not.toContain("古い世代");
    expect(clean).not.toContain("PO に");
    for (const text of [older, effort, clean])
      expect(text).not.toMatch(/切り替えました|変更しました/);
  });

  it("CANDIDATE-U-CXGUI-011: 更新できないときは最新と書かず、理由・直し方・確かめた時刻を出す", () => {
    const directory = temporaryDirectory();
    const transcriptPath = join(directory, "rollout.jsonl");
    writeFileSync(transcriptPath, sessionMeta(GUI_ROOT) + turnContext("medium"), "utf8");
    const ports = memoryPorts({ gui: freshRecords() });
    const prompt = () =>
      runCodexLaneNotice({
        event: "UserPromptSubmit",
        sessionId: "s1",
        transcriptPath,
        model: "gpt-6.2-astra",
        stateDir: join(directory, "state"),
        configPath: join(directory, "config.toml"),
        ports,
      });
    expect(prompt()).toContain("Codex の最新の ID");
    // ID は同じで、記録だけが 3 日前になり、一覧も取得できない。
    Object.assign(ports.gui, freshRecords(3 * DAY_MS));
    const stale = prompt();
    expect(stale).not.toContain("Codex の最新の ID");
    expect(stale).not.toContain("最新は gpt-");
    for (const model of Object.values(LATEST)) expect(stale).toContain(model);
    expect(stale).toContain(recordOf(LATEST.luna, 3 * DAY_MS).resolvedAt);
    expect(stale).toContain("codex_model_list_unavailable");
    expect(stale).toContain("起動は拒否されることがあります");
    expect(stale).toContain("ログイン");
    expect(stale).toContain("古い世代の gpt-6.2-astra");
    expect(prompt()).toBe("");
    // 確かめ直せたら、ID が同じでも出し直す。
    Object.assign(ports.gui, freshRecords());
    expect(prompt()).toContain("Codex の最新の ID");
  });

  it("CANDIDATE-U-CXGUI-011: 未確認の一覧だけにある新しい ID を、確かめた ID として書かない", () => {
    const record = recordOf(LATEST.astra, 3 * DAY_MS);
    const lookup = createGuiCodexModelLookup(
      memoryPorts({
        outputs: [bundledOutput([...LIST_A, { slug: "gpt-6.4-astra", visibility: "list" }])],
        gui: { astra: record },
      }),
    );
    const astra = lookup.latest("astra");
    expect(astra).toMatchObject({ ok: true, model: "gpt-6.4-astra", source: "unverified" });
    const notice = buildCodexLaneNotice({ root: { model: LATEST.astra }, latest: [astra] }) ?? "";
    // 時刻は 6.4 ではなく、一覧を最後に確かめた時刻である。
    expect(notice).toContain(
      `一覧を最後に確かめた時刻): astra=gpt-6.4-astra (${record.resolvedAt})`,
    );
    expect(notice).not.toContain(`astra=${LATEST.astra}`);
    expect(notice).toContain("最新かは未確認");
    expect(notice).not.toContain("確かめた ID");
    expect(notice).not.toContain("最新は gpt-");
  });

  it("CANDIDATE-U-CXGUI-009: 同じ内容は 1 回だけ出し、最新が変われば出し直す", () => {
    const directory = temporaryDirectory();
    const transcriptPath = join(directory, "rollout.jsonl");
    writeFileSync(transcriptPath, sessionMeta(GUI_ROOT) + turnContext("medium"), "utf8");
    const records = memoryPorts({ gui: freshRecords() });
    const prompt = () =>
      runCodexLaneNotice({
        event: "UserPromptSubmit",
        sessionId: "s1",
        transcriptPath,
        model: "gpt-6.3-astra",
        stateDir: join(directory, "state"),
        configPath: join(directory, "config.toml"),
        ports: records,
      });
    expect(prompt()).toContain("gpt-6.3-astra");
    expect(prompt()).toBe("");
    records.gui.astra = recordOf("gpt-6.4-astra");
    expect(prompt()).toContain("最新は gpt-6.4-astra");
    expect(prompt()).toBe("");
    appendFileSync(transcriptPath, turnContext("low"));
    expect(prompt()).toContain("effort は low");
  });

  it("CANDIDATE-U-CXGUI-010: 知らせは GUI の root だけに出す", () => {
    const directory = temporaryDirectory();
    const isTarget = (name: string, text: string) => {
      const path = join(directory, name);
      writeFileSync(path, text, "utf8");
      return isCodexGuiRootTranscript(path);
    };
    expect(
      isTarget("root", sessionMeta({ ...GUI_ROOT, base_instructions: "x".repeat(200_000) })),
    ).toBe(true);
    expect(isTarget("sub", sessionMeta({ ...GUI_ROOT, thread_source: "subagent" }))).toBe(false);
    expect(
      isTarget("sub-old", sessionMeta({ originator: "codex_vscode", source: { subagent: {} } })),
    ).toBe(false);
    expect(isTarget("exec", sessionMeta({ originator: "codex_exec", source: "exec" }))).toBe(false);
    expect(isTarget("claude", `${JSON.stringify({ type: "user" })}\n`)).toBe(false);
    expect(isTarget("broken", "{")).toBe(false);
    expect(isCodexGuiRootTranscript(undefined)).toBe(false);
  });
});
