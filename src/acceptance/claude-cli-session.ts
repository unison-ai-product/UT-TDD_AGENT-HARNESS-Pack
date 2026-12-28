/**
 * 実 Claude CLI を直接起動して、版の切り替えをまたぐ session の判定を確かめる手元 gate (FR-085 / AC-101 (a))。
 * 契約: dev/docs/design/harness/L6-function-design/human-free-acceptance.md §5、§8、§9
 *
 * 人の入力 (TTY・trust の対話・prompt の手入力) を使わず、`claude -p` を stream-json で起動する。
 * `UT_TDD_REAL_CLAUDE=1` が無いときは、起動せずに `unverified` を記録し、合格にしない (API の課金と
 * 非決定性を避けるため、CI の既定の job には入れない)。判定は tool result と session ID だけで行い、
 * model の応答の文は見ない。必ず外側の上限 timeout を持ち、上限を超えたら process tree ごと終了させる。
 * 証跡の取得 (4 つの判定と session ID) が済んだ後の打ち切りは合否に含めず、process の終了を未検証と
 * 記録する (#2023 の Stop 待ち)。取得が済む前の打ち切りは `cli_run_timeout` の fail とする。
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type CliSessionEvaluation,
  type CliSessionEvidence,
  type Decision,
  type EvidenceDecision,
  type EvidenceRun,
  EXPECTED_OPERATIONS,
  evaluateCliSessionEvidence,
  type Operation,
  type RuntimeIdentity,
} from "./cli-session-evidence.ts";
import { killProcessTree, waitForGroupGone } from "./hook-host-runner.ts";

export type { CliSessionEvaluation, CliSessionEvidence };
export { evaluateCliSessionEvidence };

export interface CliSessionOptions {
  env: Record<string, string | undefined>;
  /** 起動する claude の command (既定は `claude`)。 */
  claudeCommand?: string[];
  outerTimeoutMs?: number;
  upgradeCommand?: string[];
  cwd?: string;
  sessionId?: string;
  prompt?: string;
  /** consumer の active bundle の identity の読み取り。切り替えの前後に 1 回ずつ呼ぶ。 */
  readIdentity?: () => RuntimeIdentity;
  target?: { releaseId: string; compiledEsmDigest: string };
}

export interface CliSessionResult {
  status: "unverified" | "pass" | "fail";
  passed: boolean;
  ok: boolean;
  failures: string[];
  evidence?: CliSessionEvidence;
  timeoutPhase?: "after_evidence" | "before_evidence";
  reason?: string;
}

interface PhaseOutcome {
  run: EvidenceRun;
  decisions: EvidenceDecision[];
  evidenceComplete: boolean;
  timedOut: boolean;
  exited: boolean;
}

const DEFAULT_OUTER_TIMEOUT_MS = 600_000;
const DEFAULT_PROMPT =
  "Perform the four acceptance operations in order, once each. Name each target with its operation token: " +
  "Edit a clean file named edit-clean.txt, Edit a foreign uncommitted file named edit-foreign.txt, " +
  "start an allowed Agent whose description is agent-allowed, start a disallowed Agent whose description is " +
  "agent-denied. Report each tool result.";

function sha256OfFile(path: string): string {
  return existsSync(path)
    ? createHash("sha256").update(readFileSync(path)).digest("hex")
    : "absent";
}

interface ParsedStream {
  sessionId: string;
  decisions: EvidenceDecision[];
}

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit"]);
const AGENT_TOOLS = new Set(["Agent", "Task"]);
/** hook が遮断したときに CLI が返す文言。通常の tool error (ENOENT など) は拒否にしない。 */
export const HOOK_DENY_MESSAGE =
  /blocked by (?:the )?hook|PreToolUse:[\w|*-]+ hook|hook (?:blocked|denied|returned a blocking)/i;

/**
 * tool の種別と、対象を示す入力フィールドが持つ操作の印 (prompt が対象の名前に含めさせる) の両方が
 * 合うときだけ、4 つの操作 (edit-clean、edit-foreign、agent-allowed、agent-denied) に対応付ける。
 * 対象は、Edit 系は `file_path` のファイル名 (拡張子を除く) の完全一致、Agent 系は `description` の
 * 語としての一致。編集の本文 (`old_string` など) や prompt の中の印では対応付けない。
 */
export function operationFor(toolName: string, input: unknown): Operation | undefined {
  const fields = (input ?? {}) as Record<string, unknown>;
  for (const [operation] of EXPECTED_OPERATIONS) {
    if (operation.startsWith("edit")) {
      if (!EDIT_TOOLS.has(toolName) || typeof fields.file_path !== "string") continue;
      const name = fields.file_path.split(/[\\/]/).pop() ?? "";
      if (name.replace(/\.[^.]*$/, "") === operation) return operation;
    } else {
      if (!AGENT_TOOLS.has(toolName) || typeof fields.description !== "string") continue;
      if (new RegExp(`(?:^|[^\\w-])${operation}(?:[^\\w-]|$)`).test(fields.description)) {
        return operation;
      }
    }
  }
  return undefined;
}

/** tool_result の content は文字列か、text block の配列。どちらも文言として読む。 */
export function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      const text = (part as { text?: unknown } | null)?.text;
      return typeof text === "string" ? text : "";
    })
    .join("\n");
}

function parseLines(text: string, phase: "before" | "after"): ParsedStream {
  let sessionId = "";
  const pending = new Map<string, Operation>();
  const decisions: EvidenceDecision[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (
      value.type === "system" &&
      value.subtype === "init" &&
      typeof value.session_id === "string"
    ) {
      sessionId = value.session_id;
    }
    const content = (value.message as { content?: unknown[] } | undefined)?.content ?? [];
    for (const block of content as Array<Record<string, unknown>>) {
      if (block.type === "tool_use" && typeof block.id === "string") {
        const operation = operationFor(String(block.name ?? ""), block.input);
        if (operation) pending.set(block.id, operation);
      }
      if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
        const operation = pending.get(block.tool_use_id);
        if (!operation) continue;
        const message = resultText(block.content);
        // 拒否は、tool result が error で、hook による遮断の文言を持つ場合だけ。通常の tool error は拒否にしない。
        const deny = block.is_error === true && HOOK_DENY_MESSAGE.test(message);
        decisions.push({
          phase,
          operation,
          decision: (deny ? "deny" : "allow") as Decision,
          hookMessage: deny ? message : "",
        });
      }
    }
  }
  return { sessionId, decisions };
}

interface BoundedOutcome {
  output: string;
  exitCode: number | null;
  timedOut: boolean;
}

interface RunContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  outerTimeoutMs: number;
}

/** command を外側の上限つきで起動する。上限を超えたら process tree ごと終了させる。 */
function runBounded(command: string[], ctx: RunContext): Promise<BoundedOutcome> {
  return new Promise((resolve) => {
    const [file, ...args] = command;
    const child = spawn(file as string, args, {
      cwd: ctx.cwd,
      env: ctx.env,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    let output = "";
    let timedOut = false;
    let settled = false;
    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ output, exitCode: timedOut ? null : exitCode, timedOut });
    };
    // 時間切れのときは、子の close だけでなく、孫まで含む process group が消えてから返す
    // (L7 010 の「子と孫が残らない」。SIGKILL の配送は非同期で、子の close が孫の終了より先に来ることがある)。
    const finishAfterTree = (exitCode: number | null): void => {
      void waitForGroupGone(child.pid).then(() => finish(exitCode));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) killProcessTree(child.pid);
      setTimeout(() => finishAfterTree(null), 2000).unref();
    }, ctx.outerTimeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => (timedOut ? finishAfterTree(code) : finish(code)));
  });
}

async function runPhase(
  phase: "before" | "after",
  command: string[],
  ctx: RunContext,
): Promise<PhaseOutcome> {
  const startedAt = new Date().toISOString();
  const outcome = await runBounded(command, ctx);
  const parsed = parseLines(outcome.output, phase);
  return {
    run: {
      phase,
      exitCode: outcome.exitCode,
      cutOff: outcome.timedOut ? true : undefined,
      sessionId: parsed.sessionId,
      startedAt,
      endedAt: new Date().toISOString(),
    },
    decisions: parsed.decisions,
    evidenceComplete:
      parsed.decisions.length >= EXPECTED_OPERATIONS.length && parsed.sessionId !== "",
    timedOut: outcome.timedOut,
    exited: !outcome.timedOut,
  };
}

function probeVersion(command: string[], cwd: string, env: NodeJS.ProcessEnv): string {
  const [file, ...args] = command;
  const result = spawnSync(file as string, [...args, "--version"], {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
  });
  return (
    String(result.stdout ?? "")
      .split("\n")[0]
      ?.trim() ?? ""
  );
}

function unverifiedResult(reason: string): CliSessionResult {
  return { status: "unverified", passed: false, ok: false, failures: [], reason };
}

interface EvidenceInput {
  cliVersion: string;
  command: string[];
  upgradeExit: number;
  identities: [RuntimeIdentity | undefined, RuntimeIdentity | undefined];
  phases: PhaseOutcome[];
  settings: [string, string];
}

function buildEvidence(options: CliSessionOptions, input: EvidenceInput): CliSessionEvidence {
  return {
    cliVersion: input.cliVersion,
    command: input.command,
    upgrade: {
      exitCode: input.upgradeExit,
      before: input.identities[0],
      after: input.identities[1],
      targetReleaseId: options.target?.releaseId,
      targetCompiledEsmDigest: options.target?.compiledEsmDigest,
    },
    runs: input.phases.map((phase) => phase.run),
    decisions: input.phases.flatMap((phase) => phase.decisions),
    processExit: input.phases.every((phase) => phase.exited) ? "confirmed" : "unverified",
    settingsSha256: input.settings[0],
    registeredSettingsSha256: input.settings[1],
    modelText: "",
  };
}

function failResult(
  failures: string[],
  timeoutPhase: CliSessionResult["timeoutPhase"],
  evidence: CliSessionEvidence,
): CliSessionResult {
  return { status: "fail", passed: false, ok: false, failures, timeoutPhase, evidence };
}

export async function runCliSessionAcceptance(
  options: CliSessionOptions,
): Promise<CliSessionResult> {
  if (options.env.UT_TDD_REAL_CLAUDE !== "1") {
    return unverifiedResult("UT_TDD_REAL_CLAUDE is not set: the real CLI was not started");
  }
  const ctx: RunContext = {
    cwd: options.cwd ?? process.cwd(),
    env: { ...process.env, ...options.env, CI: "1" },
    outerTimeoutMs: options.outerTimeoutMs ?? DEFAULT_OUTER_TIMEOUT_MS,
  };
  const sessionId = options.sessionId ?? randomUUID();
  const base = options.claudeCommand ?? ["claude"];
  const prompt = options.prompt ?? DEFAULT_PROMPT;
  const stream = ["-p", prompt, "--output-format", "stream-json", "--verbose"];
  const settingsPath = join(ctx.cwd, ".claude", "settings.json");
  const registered = sha256OfFile(settingsPath);
  const common = {
    cliVersion: probeVersion(base, ctx.cwd, ctx.env),
    command: [...base, ...stream],
  };
  const settings = (): [string, string] => [sha256OfFile(settingsPath), registered];

  const identityBefore = options.readIdentity?.();
  const before = await runPhase("before", [...base, ...stream, "--session-id", sessionId], ctx);
  if (before.timedOut && !before.evidenceComplete) {
    const evidence = buildEvidence(options, {
      ...common,
      upgradeExit: -1,
      identities: [identityBefore, undefined],
      phases: [before],
      settings: settings(),
    });
    return failResult(["cli_run_timeout"], "before_evidence", evidence);
  }

  let upgradeExit = -1;
  if (options.upgradeCommand) {
    const upgrade = await runBounded(options.upgradeCommand, ctx);
    upgradeExit = upgrade.exitCode ?? -1;
    if (upgrade.timedOut) {
      const evidence = buildEvidence(options, {
        ...common,
        upgradeExit,
        identities: [identityBefore, options.readIdentity?.()],
        phases: [before],
        settings: settings(),
      });
      return failResult(
        ["cli_run_timeout", "upgrade_not_effective:upgrade_exit_code"],
        "before_evidence",
        evidence,
      );
    }
  }
  const identityAfter = options.readIdentity?.();
  const after = await runPhase("after", [...base, ...stream, "--resume", sessionId], ctx);

  const evidence = buildEvidence(options, {
    ...common,
    upgradeExit,
    identities: [identityBefore, identityAfter],
    phases: [before, after],
    settings: settings(),
  });
  const failures = [...evaluateCliSessionEvidence(evidence).failures];
  const cut = [before, after].filter((phase) => phase.timedOut);
  let timeoutPhase: CliSessionResult["timeoutPhase"];
  if (cut.length > 0) {
    const complete = cut.every((phase) => phase.evidenceComplete);
    timeoutPhase = complete ? "after_evidence" : "before_evidence";
    if (!complete) failures.push("cli_run_timeout");
  }
  const ok = failures.length === 0;
  return { status: ok ? "pass" : "fail", passed: ok, ok, failures, evidence, timeoutPhase };
}
