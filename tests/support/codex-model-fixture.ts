import {
  constants,
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GuiCodexModelPorts } from "../../src/runtime/codex-model/gui-lookup.ts";
import type {
  CodexModelListOutput,
  CodexModelRecord,
} from "../../src/runtime/codex-model/resolution.ts";
import type { CodexModelSeries } from "../../src/shared/codex-model-series.ts";

/** Issue #2939 の fixture。実 Codex、実ネットワーク、実 `~/.codex` は使わない。 */
export const NOW = new Date("2026-12-22T12:00:00.000Z");
export const HOUR_MS = 60 * 60_000;
export const DAY_MS = 24 * HOUR_MS;

export interface ListedModel {
  readonly slug: string;
  readonly visibility?: string;
  readonly upgrade?: { readonly retirement_at?: string } | null;
}

const show = (slug: string): ListedModel => ({ slug, visibility: "list", upgrade: null });
const hide = (slug: string): ListedModel => ({ slug, visibility: "hide", upgrade: null });

/** 一覧 A (最新)。 */
export const LIST_A: readonly ListedModel[] = [
  show("gpt-6.3-astra"),
  show("gpt-6.2-astra"),
  show("gpt-6.2-sol"),
  hide("gpt-reserve"),
  show("gpt-6.1-terra"),
  show("gpt-6.1-sol"),
  show("gpt-6-luna"),
  show("gpt-5.6-luna"),
  hide("gpt-5.6-sol"),
  hide("codex-auto-review"),
];

/** 一覧 B (engine に同梱の古い一覧)。 */
export const LIST_B: readonly ListedModel[] = [
  show("gpt-6-astra"),
  show("gpt-6.1-sol"),
  show("gpt-6-sol"),
  show("gpt-6-terra"),
  show("gpt-5.6-luna"),
];

export const listJson = (models: readonly ListedModel[]): string => JSON.stringify({ models });

export const cacheJson = (models: readonly ListedModel[], fetchedAt: Date): string =>
  JSON.stringify({ fetched_at: fetchedAt.toISOString(), client_version: "0.0.0", models });

/** 今回更新された一覧。 */
export const refreshedOutput = (
  models: readonly ListedModel[],
  at: Date = NOW,
): CodexModelListOutput => ({
  stdout: listJson(models),
  cacheText: cacheJson(models, at),
  endedAt: at,
});

/** 更新できず、同梱の一覧だけが返った場合。 */
export const bundledOutput = (
  models: readonly ListedModel[] = LIST_B,
  at: Date = NOW,
): CodexModelListOutput => ({ stdout: listJson(models), cacheText: undefined, endedAt: at });

export const recordOf = (
  model: string | null,
  ageMs = 0,
  retirementAt: string | null = null,
): CodexModelRecord => {
  const at = new Date(NOW.getTime() - ageMs).toISOString();
  return { model, retirementAt, fetchedAt: at, resolvedAt: at };
};

export type RecordTable = Partial<Record<CodexModelSeries, CodexModelRecord>>;

export interface MemoryPorts extends GuiCodexModelPorts {
  readonly gui: RecordTable;
  readonly calls: { fetch: number };
}

export function memoryPorts(options: {
  readonly outputs?: ReadonlyArray<CodexModelListOutput | undefined>;
  readonly gui?: RecordTable;
  readonly cli?: RecordTable;
  readonly now?: () => Date;
  readonly engineMissing?: () => boolean;
}): MemoryPorts {
  const gui: RecordTable = { ...options.gui };
  const calls = { fetch: 0 };
  return {
    gui,
    calls,
    fetchList: () => {
      const output = options.outputs?.[calls.fetch];
      calls.fetch += 1;
      return output;
    },
    readRecord: (series) => gui[series],
    writeRecord: (series, record) => {
      gui[series] = record;
    },
    engineMissing: options.engineMissing ?? (() => false),
    readCliRecord: (series) => options.cli?.[series],
    now: options.now ?? (() => NOW),
  };
}

/** stub の engine の動作。`$CODEX_HOME/stub.json` に置く。 */
export interface StubEngine {
  readonly models?: readonly ListedModel[];
  /** false なら cache を書かない (同梱の一覧だけを返す)。 */
  readonly refreshed?: boolean;
  readonly exitCode?: number;
  readonly sleepMs?: number;
}

const ENGINE_BIN: Partial<Record<NodeJS.Platform, readonly [string, string]>> = {
  win32: ["windows-x86_64", "codex.exe"],
  linux: ["linux-x86_64", "codex"],
  darwin: ["macos-aarch64", "codex"],
};

/**
 * `codex` という名前の node に差し込む preload。engine として起動されたときだけ動き、
 * `debug models` への応答と、呼ばれた引数の記録をして終わる。
 */
const STUB_SOURCE = `
const fs = require("node:fs");
const path = require("node:path");
if (/^codex(\\.exe)?$/.test(path.basename(process.execPath))) {
  const home = process.env.CODEX_HOME;
  const stub = JSON.parse(fs.readFileSync(path.join(home, "stub.json"), "utf8"));
  // node は最初の引数を script の絶対 path に直すので、元の語へ戻す。
  const args = [path.basename(process.argv[1] ?? ""), ...process.argv.slice(2)];
  const input = args[0] === "exec" ? fs.readFileSync(0, "utf8") : "";
  fs.appendFileSync(
    path.join(home, "calls.jsonl"),
    JSON.stringify({ engine: process.execPath, args, stdinBytes: input.length }) + "\\n",
  );
  if (args[0] === "debug") {
    if (stub.sleepMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stub.sleepMs);
    if (stub.refreshed) {
      fs.writeFileSync(
        path.join(home, "models_cache.json"),
        JSON.stringify({ fetched_at: new Date().toISOString(), models: stub.models }),
      );
    }
    fs.writeSync(1, JSON.stringify({ models: stub.models ?? [] }));
    process.exit(stub.exitCode ?? 0);
  }
  fs.writeSync(1, "stub answer\\n");
  process.exit(0);
}
`;

/** この PC の VS Code と、VS Code Remote の接続先。 */
export type GuiExtensionRoot = ".vscode" | ".vscode-server";

export interface CodexSandbox {
  readonly root: string;
  readonly repo: string;
  readonly home: string;
  readonly codexHome: string;
  readonly env: NodeJS.ProcessEnv;
  readonly setEngine: (stub: StubEngine) => void;
  /** 拡張機能の版ごとに stub の engine を置き、その path を返す。`root` は home の下の directory 名。 */
  readonly installGuiEngine: (version: string, root?: GuiExtensionRoot) => string;
  readonly installEngine: (path: string) => string;
  readonly calls: () => Array<{ engine: string; args: string[]; stdinBytes: number }>;
  readonly dispose: () => void;
}

export function createCodexSandbox(initRepo: (repo: string) => void): CodexSandbox {
  const root = mkdtempSync(join(tmpdir(), "codex-model-"));
  const repo = join(root, "repo");
  const home = join(root, "home");
  const codexHome = join(home, ".codex");
  mkdirSync(repo, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  const stubPath = join(root, "stub-engine.cjs");
  writeFileSync(stubPath, STUB_SOURCE, "utf8");
  writeFileSync(join(codexHome, "stub.json"), "{}", "utf8");
  initRepo(repo);
  const installEngine = (path: string): string => {
    mkdirSync(join(path, ".."), { recursive: true });
    try {
      linkSync(process.execPath, path);
    } catch {
      // 既にある path へは書かない。node への hard link なら、node 本体を上書きしてしまう。
      copyFileSync(process.execPath, path, constants.COPYFILE_EXCL);
    }
    return path;
  };
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: codexHome,
    CLAUDE_PROJECT_DIR: repo,
    UT_TDD_PROJECT_DIR: repo,
    NODE_OPTIONS: `--require ${JSON.stringify(stubPath.replaceAll("\\", "/"))}`,
  };
  delete env.UT_TDD_ALLOW_RAW_AGENT;
  return {
    root,
    repo,
    home,
    codexHome,
    env,
    setEngine: (stub) => writeFileSync(join(codexHome, "stub.json"), JSON.stringify(stub), "utf8"),
    installGuiEngine: (version, extensionRoot = ".vscode") => {
      const [directory, executable] = ENGINE_BIN[process.platform] ?? ["linux-x86_64", "codex"];
      return installEngine(
        join(
          home,
          extensionRoot,
          "extensions",
          `openai.chatgpt-${version}`,
          "bin",
          directory,
          executable,
        ),
      );
    },
    installEngine,
    calls: () => {
      let text: string;
      try {
        text = readFileSync(join(codexHome, "calls.jsonl"), "utf8");
      } catch {
        return [];
      }
      return text
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { engine: string; args: string[]; stdinBytes: number });
    },
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}
