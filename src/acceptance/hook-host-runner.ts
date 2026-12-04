/**
 * hook を登録どおりの timeout で起動する決定的な実行器 (FR-085 / AC-101 (b))。
 * 契約: docs/design/harness/L6-function-design/human-free-acceptance.md §6、§9 (I3、I4、I8)
 *
 * `.claude/settings.json` から対象 hook の command・`timeout` (秒)・`onFailure` を読み、host と同じ条件で
 * process を起動する。時間切れのときは process tree ごと終了させる。判定は `onFailure` から導く。
 * 実行器は host の kill の模型であり、host と同じ挙動かは実 CLI との突き合わせ (L7 017) が要る。
 * settings と hook の script は読むだけで、書き換えない。
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

export type HookHostVerdict = "block" | "allow_on_failure" | "allow";

export interface HookHostOptions {
  settingsPath: string;
  event: string;
  matcher: string;
  cwd: string;
}

export interface HookHostResult {
  verdict: HookHostVerdict;
  timedOut: boolean;
  elapsedMs: number;
  exitCode: number | null;
}

interface RegisteredHook {
  command: string;
  timeoutMs: number;
  onFailure: string | undefined;
}

interface SettingsHook {
  command?: unknown;
  timeout?: unknown;
  onFailure?: unknown;
}
interface SettingsEntry {
  matcher?: unknown;
  hooks?: SettingsHook[];
}

function registeredHook(options: HookHostOptions): RegisteredHook {
  const settings = JSON.parse(readFileSync(options.settingsPath, "utf8")) as {
    hooks?: Record<string, SettingsEntry[]>;
  };
  const entries = settings.hooks?.[options.event] ?? [];
  const entry = entries.find((candidate) => candidate.matcher === options.matcher);
  const hook = entry?.hooks?.[0];
  if (!hook || typeof hook.command !== "string") {
    throw new Error(`no hook registered for ${options.event} / ${options.matcher}`);
  }
  if (typeof hook.timeout !== "number" || !(hook.timeout > 0)) {
    throw new Error(`hook for ${options.event} / ${options.matcher} has no registered timeout`);
  }
  return {
    command: hook.command,
    timeoutMs: hook.timeout * 1000,
    onFailure: typeof hook.onFailure === "string" ? hook.onFailure : undefined,
  };
}

/**
 * Windows の taskkill /T /F を待つ上限。負荷時の Windows では tree の列挙と終了に 2.5〜3.5 秒かかった
 * (#2177 r1 の実測: 打ち切りの run の所要 5568〜6535ms、外側の上限 3000ms)。上限が無いと後始末が無制限に延びる。
 */
export const TASKKILL_TIMEOUT_MS = 5000;

/** process tree ごと終了させる。Windows は taskkill、POSIX は process group。 */
export function killProcessTree(pid: number): void {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      timeout: TASKKILL_TIMEOUT_MS,
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 既に終了している。
    }
  }
}

/** POSIX で、process group (detached で起動した子とその孫) が消えるまで短く待つ。Windows は taskkill /T が同期で終える。 */
export async function waitForGroupGone(pid: number | undefined): Promise<void> {
  if (pid === undefined || process.platform === "win32") return;
  for (let i = 0; i < 25; i++) {
    try {
      process.kill(-pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export function runHookUnderHostTimeout(options: HookHostOptions): Promise<HookHostResult> {
  const hook = registeredHook(options);
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(hook.command, {
      cwd: options.cwd,
      shell: true,
      stdio: "ignore",
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    let timedOut = false;
    let settled = false;
    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const failed = timedOut || exitCode === null || (exitCode !== 0 && exitCode !== 2);
      const verdict: HookHostVerdict =
        exitCode === 2
          ? "block"
          : failed
            ? hook.onFailure === "block"
              ? "block"
              : "allow_on_failure"
            : "allow";
      resolve({ verdict, timedOut, elapsedMs: Date.now() - started, exitCode });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) killProcessTree(child.pid);
      // tree の終了後に close が来ない場合の保険。
      setTimeout(() => finish(null), 2000).unref();
    }, hook.timeoutMs);
    child.on("exit", () => {
      // 孫が残らないよう、process group の終了を短く待ってから結果を返す (POSIX)。
      if (timedOut) void waitForGroupGone(child.pid).then(() => finish(null));
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (!timedOut) finish(code);
    });
  });
}
