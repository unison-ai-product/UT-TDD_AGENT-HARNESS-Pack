import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type {
  DoctorCheckLines,
  DoctorRunner,
  DoctorRunnerOutput,
  DoctorRunnerRequest,
} from "./isolated-doctor-port.ts";

interface ProcessResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
  signal: NodeJS.Signals | null;
}
export interface IsolatedDoctorProcessRequest {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}
export type IsolatedDoctorProcess = (request: IsolatedDoctorProcessRequest) => ProcessResult;

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(?:GIT_|NODE_OPTIONS$|NODE_PATH$|UT_TDD_|NPM_CONFIG_)/i.test(key)) continue;
    if (value !== undefined) env[key] = value;
  }
  return env;
}

const realProcess: IsolatedDoctorProcess = ({ command, args, cwd, env }) => {
  const result = spawnSync(command, [...args], {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    ...(result.error ? { error: result.error } : {}),
    signal: result.signal,
  };
};

function commandOutput(result: ProcessResult, label: string): string {
  if (result.error || result.signal !== null || result.status !== 0) {
    throw new Error(
      `${label} failed to start or was interrupted: ${result.error ?? result.signal ?? "unknown"}`,
    );
  }
  return result.stdout;
}

// 1 件に改行があると、2 行目以降が検査を通らずに隠れるので読まない。
function isMessageList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((m) => typeof m === "string" && !/[\r\n]/.test(m));
}

/** timing 1 件を、行の範囲の終わり end から数えて読む。形か件数が合わなければ null。 */
function parseTiming(timing: unknown, end: number): DoctorCheckLines | null {
  const { id, ok, message_count: count } = (timing ?? {}) as Record<string, unknown>;
  if (typeof id !== "string" || typeof ok !== "boolean") return null;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0 || count > end)
    return null;
  return { id, ok, start: end - count, end };
}

/** `doctor --json --timing` の出力を読む。check ごとの ok と行数が messages と合わなければ null。 */
function parseDoctorJson(
  stdout: string,
): { messages: string[]; checks: DoctorCheckLines[] } | null {
  let parsed: { messages?: unknown; timings?: unknown } | null;
  try {
    parsed = JSON.parse(stdout) as typeof parsed;
  } catch {
    return null;
  }
  const messages = parsed?.messages;
  const timings = parsed?.timings;
  if (!isMessageList(messages) || !Array.isArray(timings)) return null;
  if (new Set(timings.map((timing) => timing?.id)).size !== timings.length) return null;
  const checks: DoctorCheckLines[] = [];
  let end = messages.length;
  for (const timing of [...timings].reverse()) {
    const check = parseTiming(timing, end);
    if (!check) return null;
    checks.unshift(check);
    end = check.start;
  }
  return { messages, checks };
}

export function createIsolatedDoctorRunner(
  runProcess: IsolatedDoctorProcess = realProcess,
): DoctorRunner {
  return async ({ checkoutPath, hMoveInput }: DoctorRunnerRequest): Promise<DoctorRunnerOutput> => {
    const root = realpathSync(checkoutPath);
    const env = cleanEnv();
    const gitRootText = commandOutput(
      runProcess({ command: "git", args: ["rev-parse", "--show-toplevel"], cwd: root, env }),
      "git root check",
    ).trim();
    const commonText = commandOutput(
      runProcess({ command: "git", args: ["rev-parse", "--git-common-dir"], cwd: root, env }),
      "git common-dir check",
    ).trim();
    const canonicalRoot = realpathSync(gitRootText);
    const commonDir = realpathSync(resolve(root, commonText));
    if (canonicalRoot !== root || commonDir !== resolve(root, ".git")) {
      throw new Error("checkout is not a canonical isolated Git root");
    }
    const npmArgs = ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline"];
    const npmCommand =
      process.platform === "win32"
        ? (env.ComSpec ?? join(env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"))
        : "npm";
    const npmInvocation =
      process.platform === "win32" ? ["/d", "/s", "/c", `npm ${npmArgs.join(" ")}`] : npmArgs;
    const install = runProcess({ command: npmCommand, args: npmInvocation, cwd: root, env });
    if (install.error || install.signal !== null || install.status !== 0) {
      throw new Error(
        `isolated npm ci failed: ${install.error ?? install.signal ?? install.stderr}`,
      );
    }
    const doctor = runProcess({
      command: process.execPath,
      args: hMoveInput
        ? [join(root, "src", "doctor", "hmove-doctor-command.ts"), JSON.stringify(hMoveInput)]
        : [join(root, "src", "cli.ts"), "doctor", "--json", "--timing"],
      cwd: root,
      env,
    });
    if (doctor.error || doctor.signal !== null || doctor.status === null) {
      throw new Error(
        `isolated doctor failed to start: ${doctor.error ?? doctor.signal ?? "unknown"}`,
      );
    }
    const parsed = parseDoctorJson(doctor.stdout);
    const stderrMessages = doctor.stderr.split(/\r?\n/).filter(Boolean);
    const messages = [...(parsed?.messages ?? []), ...stderrMessages];
    const hasDoctorDiagnostic = messages.some((message) =>
      /^(?:doctor: )?[a-z][a-z0-9-]* (?:-|—) violation(?::\s*|\s+)\S.+$/.test(message),
    );
    if (!parsed || (doctor.status !== 0 && !hasDoctorDiagnostic)) {
      throw new Error(
        `isolated doctor exited ${doctor.status} without doctor diagnostics: ${doctor.stderr.slice(-2000)}`,
      );
    }
    return {
      ok: doctor.status === 0,
      exitCode: doctor.status,
      messages,
      checks: parsed.checks,
    };
  };
}
