import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nodeGuiCodexModelPorts } from "../src/runtime/codex-model/gui-lookup.ts";
import { runCodexLaneNotice } from "../src/runtime/codex-model/lane-notice.ts";
import { resolveGuiCodexCommand } from "../src/runtime/codex-model/node-ports.ts";
import {
  check,
  freshRecords,
  GUI_ROOT,
  LATEST,
  REPO,
  sessionMeta,
  spawnInput,
  temporaryDirectory,
  turnContext,
} from "./support/codex-gui-lane.ts";
import {
  type CodexSandbox,
  createCodexSandbox,
  DAY_MS,
  type GuiExtensionRoot,
  LIST_A,
  memoryPorts,
  NOW,
  recordOf,
  refreshedOutput,
} from "./support/codex-model-fixture.ts";
import { ensureTrackedProjectIdentity } from "./support/project-identity-fixture.ts";

const REMOTE = ".vscode-server";
const NOT_FOUND = "拡張機能 (openai.chatgpt-*) に同梱の codex が見つかりません";
const SEARCHED = "~/.vscode/extensions、~/.vscode-server/extensions";

function expectMissingRemedy(text: string | undefined): void {
  expect(text).toContain(NOT_FOUND);
  expect(text).toContain(SEARCHED);
  expect(text).toContain("入れて");
  expect(text).not.toContain("ログイン");
}

function expectNetworkRemedy(text: string | undefined): void {
  expect(text).toContain("ログイン");
  expect(text).not.toContain("見つかりません");
}

describe("VS Code Remote の拡張機能の探索 (Issue #3209)", () => {
  let box: CodexSandbox;
  const reset = () => {
    for (const path of [
      join(box.home, ".vscode"),
      join(box.home, REMOTE),
      join(box.repo, ".git", "ut-tdd-runtime", "codex-models"),
      join(box.codexHome, "models_cache.json"),
      join(box.codexHome, "calls.jsonl"),
    ]) {
      rmSync(path, { recursive: true, force: true });
    }
  };
  const spawnAgent = (model: string) =>
    spawnSync(process.execPath, [join(REPO, "src/cli.ts"), "hook", "agent-guard"], {
      cwd: box.repo,
      env: box.env,
      input: JSON.stringify(spawnInput(model)),
      encoding: "utf8",
      windowsHide: true,
    });

  beforeAll(() => {
    box = createCodexSandbox((repo) => ensureTrackedProjectIdentity(repo));
  }, 120_000);
  beforeEach(reset);
  afterAll(() => box?.dispose(), 120_000);

  it("CANDIDATE-U-CXGUI-017: 2 か所を探し、場所によらず最も新しい版を選ぶ", () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly installed: ReadonlyArray<readonly [GuiExtensionRoot, string]>;
      readonly chosen: number;
    }> = [
      { name: "ローカルのみ", installed: [[".vscode", "26.9.1"]], chosen: 0 },
      { name: "Remote のみ", installed: [[REMOTE, "26.9.1"]], chosen: 0 },
      {
        name: "Remote が新しい",
        installed: [
          [".vscode", "26.9.1"],
          [REMOTE, "26.10.2"],
        ],
        chosen: 1,
      },
      {
        name: "ローカルが新しい",
        installed: [
          [".vscode", "26.10.2"],
          [REMOTE, "26.9.1"],
        ],
        chosen: 0,
      },
      {
        name: "同じ版",
        installed: [
          [".vscode", "26.10.2"],
          [REMOTE, "26.10.2"],
        ],
        chosen: 0,
      },
    ];
    for (const { name, installed, chosen } of cases) {
      reset();
      const paths = installed.map(([root, version]) => box.installGuiEngine(version, root));
      expect(resolveGuiCodexCommand(box.env), name).toBe(paths[chosen]);
    }
    reset();
    expect(resolveGuiCodexCommand(box.env), "どちらにも無い").toBeUndefined();
    // その OS 用の codex が無い版は、新しくても候補にしない。
    const local = box.installGuiEngine("26.9.1");
    mkdirSync(join(box.home, REMOTE, "extensions", "openai.chatgpt-26.10.2", "bin", "other-os"), {
      recursive: true,
    });
    expect(resolveGuiCodexCommand(box.env), "OS 用の codex が無い").toBe(local);
  }, 120_000);

  it("CANDIDATE-U-CXGUI-017: 報告された Linux の Remote の配置を見つける", () => {
    const codex = join(
      box.home,
      REMOTE,
      "extensions",
      "openai.chatgpt-26.10.2",
      "bin",
      "linux-x86_64",
      "codex",
    );
    mkdirSync(dirname(codex), { recursive: true });
    writeFileSync(codex, "", "utf8");
    expect(resolveGuiCodexCommand(box.env, "linux")).toBe(codex);
  });

  it("CANDIDATE-U-CXGUI-018: Remote だけの環境で、最新の Luna は通り、Codex の ID でないものは拒否する", () => {
    const engine = box.installGuiEngine("26.10.2", REMOTE);
    box.setEngine({ refreshed: true, models: LIST_A });
    const allowed = spawnAgent(LATEST.luna);
    expect(allowed.status, allowed.stderr).toBe(0);
    expect(box.calls().map((call) => call.engine)).toEqual([engine]);
    expect(spawnAgent("sonnet").status).toBe(2);
  }, 180_000);

  it("CANDIDATE-U-CXGUI-018: 見つからないときは、探した場所と直し方を示して拒否する", () => {
    box.setEngine({ refreshed: true, models: LIST_A });
    for (const model of [LATEST.luna, "sonnet"]) {
      const denied = spawnAgent(model);
      expect(denied.status, model).toBe(2);
      expect(denied.stderr).toContain("codex_model_list_unavailable");
      expectMissingRemedy(denied.stderr);
      expect(denied.stderr).not.toContain(box.home);
    }
    expect(box.calls()).toEqual([]);
  }, 180_000);

  it("CANDIDATE-U-CXGUI-018: 見つかるが取得に失敗したときは、通信とログインを案内する", () => {
    box.installGuiEngine("26.10.2", REMOTE);
    box.setEngine({ exitCode: 1 });
    for (const model of [LATEST.luna, "sonnet"]) {
      const denied = spawnAgent(model);
      expect(denied.status, model).toBe(2);
      expect(denied.stderr).toContain("codex_model_list_unavailable");
      expectNetworkRemedy(denied.stderr);
    }
  }, 180_000);

  it("CANDIDATE-U-CXGUI-018: 本番の port は、同梱の codex があるかを答える", () => {
    const ports = nodeGuiCodexModelPorts(box.repo, { timeoutMs: 1, env: box.env });
    expect(ports.engineMissing()).toBe(true);
    box.installGuiEngine("26.10.2", REMOTE);
    expect(ports.engineMissing()).toBe(false);
  }, 120_000);
});

describe("拡張機能が見つからないときの直し方 (Issue #3209)", () => {
  it("CANDIDATE-U-CXGUI-018: 期限切れと提供終了でも、理由を変えずに同じ直し方を示す", () => {
    const past = new Date(NOW.getTime() - 1).toISOString();
    for (const [reason, record] of [
      ["codex_model_record_expired", recordOf(LATEST.luna, 7 * DAY_MS + 1)],
      ["codex_model_latest_unavailable", recordOf(LATEST.luna, 0, past)],
    ] as const) {
      const ports = memoryPorts({ gui: { luna: record }, engineMissing: () => true });
      for (const model of [LATEST.luna, "sonnet", undefined]) {
        const decision = check(model, ports);
        expect(decision.code, `${reason}/${model}`).toBe(2);
        expect(decision.message).toContain(reason);
        expectMissingRemedy(decision.message);
      }
    }
  });

  const noticeRunner = (ports: ReturnType<typeof memoryPorts>) => {
    const directory = temporaryDirectory();
    const transcriptPath = join(directory, "rollout.jsonl");
    writeFileSync(transcriptPath, sessionMeta(GUI_ROOT) + turnContext("medium"), "utf8");
    return (event: "SessionStart" | "UserPromptSubmit") =>
      runCodexLaneNotice({
        event,
        sessionId: "s1",
        transcriptPath,
        model: LATEST.astra,
        stateDir: join(directory, "state"),
        configPath: join(directory, "config.toml"),
        ports,
      });
  };

  it("CANDIDATE-U-CXGUI-019: 知らせにも同じ直し方を出し、入れた直後の prompt で取得する", () => {
    let missing = true;
    const notice = noticeRunner({
      ...memoryPorts({ engineMissing: () => missing }),
      fetchList: () => (missing ? undefined : refreshedOutput(LIST_A)),
    });
    expectMissingRemedy(notice("SessionStart"));
    expect(notice("UserPromptSubmit")).toBe("");
    missing = false;
    const recovered = notice("UserPromptSubmit");
    expect(recovered).toContain(`luna=${LATEST.luna}`);
    expect(recovered).not.toContain("確かめられません");
  });

  it("CANDIDATE-U-CXGUI-019: 記録で続ける間も、直し方が変われば出し直す", () => {
    let missing = false;
    const notice = noticeRunner(
      memoryPorts({ gui: freshRecords(3 * DAY_MS), engineMissing: () => missing }),
    );
    expectNetworkRemedy(notice("UserPromptSubmit"));
    missing = true;
    const changed = notice("UserPromptSubmit");
    expectMissingRemedy(changed);
    expect(changed).toContain(LATEST.luna);
    expect(notice("UserPromptSubmit")).toBe("");
  });
});
