/**
 * GUI に同梱の engine の場所と、一覧の取得の実行 (Issue #2939)。
 * 契約: dev/docs/design/harness/L6-function-design/codex-gui-lane-model-currency.md §5.3
 *
 * 入力のたびに動く hook が読み込むので、CLI の委譲 (`adapter.ts`) には依存しない。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { newestVersioned, type VersionedCandidate } from "../../shared/versioned-candidate.ts";
import type { CodexModelListOutput } from "./resolution.ts";

export const CODEX_LIST_ARGS = ["debug", "models"] as const;
const LIST_MAX_BUFFER = 64 * 1024 * 1024;
const EXTENSION_PREFIX = "openai.chatgpt-";
/** 拡張機能を探す場所 (home の下)。この PC の VS Code、VS Code Remote の接続先の順。 */
export const GUI_EXTENSION_ROOTS = [".vscode/extensions", ".vscode-server/extensions"] as const;
const EXTENSION_BIN_PREFIX: Partial<Record<NodeJS.Platform, string>> = {
  win32: "windows-",
  darwin: "macos-",
  linux: "linux-",
};

const homeOf = (env: NodeJS.ProcessEnv): string => env.USERPROFILE ?? env.HOME ?? homedir();

export function codexHomeOf(env: NodeJS.ProcessEnv): string {
  return env.CODEX_HOME || join(homeOf(env), ".codex");
}

function directoryNames(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

/** VS Code の拡張機能のうち、最も新しい版に同梱された `codex`。同じ版は先の場所を使う。無ければ undefined。 */
export function resolveGuiCodexCommand(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const binPrefix = EXTENSION_BIN_PREFIX[platform];
  if (binPrefix === undefined) return undefined;
  const executable = platform === "win32" ? "codex.exe" : "codex";
  const candidates = GUI_EXTENSION_ROOTS.flatMap((extensionRoot): VersionedCandidate[] => {
    const root = join(homeOf(env), extensionRoot);
    return directoryNames(root)
      .filter((name) => name.startsWith(EXTENSION_PREFIX))
      .flatMap((name) =>
        directoryNames(join(root, name, "bin"))
          .filter((bin) => bin.startsWith(binPrefix))
          .map((bin) => ({
            path: join(root, name, "bin", bin, executable),
            version: name.slice(EXTENSION_PREFIX.length),
          })),
      );
  });
  return newestVersioned(candidates) ?? undefined;
}

export interface CodexListInvocation {
  readonly command: string;
  readonly args: string[];
  readonly shell?: boolean;
  readonly windowsVerbatimArguments?: boolean;
}

export function guiListInvocation(env: NodeJS.ProcessEnv): CodexListInvocation | undefined {
  const command = resolveGuiCodexCommand(env);
  return command === undefined ? undefined : { command, args: [...CODEX_LIST_ARGS] };
}

function runCodexModelList(
  invocation: CodexListInvocation,
  input: { readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number },
): CodexModelListOutput | undefined {
  const run = spawnSync(invocation.command, invocation.args, {
    encoding: "utf8",
    env: input.env,
    killSignal: "SIGKILL",
    maxBuffer: LIST_MAX_BUFFER,
    shell: invocation.shell ?? false,
    stdio: ["ignore", "pipe", "ignore"],
    timeout: input.timeoutMs,
    windowsHide: true,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments ?? false,
  });
  const endedAt = new Date();
  if (run.error || run.status !== 0) return undefined;
  const cachePath = join(codexHomeOf(input.env), "models_cache.json");
  const cacheText = existsSync(cachePath) ? readFileSync(cachePath, "utf8") : undefined;
  return { stdout: run.stdout, cacheText, endedAt };
}

/** 一覧を 1 回取得する。非 0 終了、時間切れ、cache の読み取りの失敗を含め、取れなければ undefined (例外を出さない)。 */
export function fetchCodexModelListWith(
  resolveInvocation: () => CodexListInvocation | undefined,
  input: { readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number },
): CodexModelListOutput | undefined {
  try {
    const invocation = resolveInvocation();
    return invocation && runCodexModelList(invocation, input);
  } catch {
    return undefined;
  }
}
