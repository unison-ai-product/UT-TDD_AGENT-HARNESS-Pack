import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, win32 } from "node:path";
import { modelOverrideSchema, reasoningEffortSchema } from "../schema/team.ts";
import {
  compareLenientVersion,
  newestVersioned,
  type VersionedCandidate,
} from "../shared/versioned-candidate.ts";
import {
  ADAPTER_AVAILABLE_MESSAGE,
  ADAPTER_CONTEXT_HEADER,
  ADAPTER_DRY_RUN_MESSAGE,
  CLAUDE_EFFORT_ENV,
  CLAUDE_EFFORT_FLAG,
  CLAUDE_MODEL_FLAG,
  CLAUDE_STDIN_ARGS,
  CODEX_MODEL_FLAG,
  CODEX_STDIN_ARGS,
  OPTIONAL_SKILL_LABEL,
  REQUIRED_SKILL_LABEL,
  unavailableProviderMessage,
} from "./adapter-policy.ts";
import { CODEX_WORKSPACE_WRITE_ROLES } from "./agent-guard-policy.ts";
import type { ExecutionMode } from "./detect.ts";
import { findOnPath, type PathFs } from "./path-lookup.ts";

export type AdapterProvider = "claude" | "codex";

export interface AdapterIntent {
  provider: AdapterProvider;
  role: string;
  task: string;
  planId?: string;
  model?: string;
  effort?: string;
  execute?: boolean;
  /** codex の起動直前に解決した世代付き ID。execute では必須 (#2939)。 */
  resolvedModel?: string;
  contextInjection?: AdapterContextInjection;
}

export interface AdapterContextInjection {
  required_paths: string[];
  optional_paths: string[];
}

export interface AdapterPlan {
  provider: AdapterProvider;
  available: boolean;
  command: string;
  args: string[];
  /**
   * Provider prompts are carried by stdin. Windows `.cmd` provider shims are
   * launched via cmd.exe with Node `shell:false`; argv carries only fixed flags
   * plus validated model metadata, never the free-form task text.
   */
  stdin?: string;
  env?: Record<string, string>;
  dry_run: boolean;
  plan_id?: string;
  model?: string;
  effort?: string;
  context_injection?: AdapterContextInjection;
  messages: string[];
}

export type AdapterErrorClass = "provider_error" | "malformed_output";

export interface ProviderRunResult {
  status: number | null;
  signal?: string | null;
  stdout?: string | Buffer | null;
  stderr?: string | Buffer | null;
  error?: unknown;
}

export type InvokeResult =
  | {
      ok: true;
      provider: AdapterProvider;
      plan_id?: string;
      command: string;
      args: string[];
      exit_code: number;
      output: string;
      stderr: string;
    }
  | {
      ok: false;
      provider: AdapterProvider;
      plan_id?: string;
      command: string;
      args: string[];
      exit_code: number | null;
      signal: string | null;
      error_class: AdapterErrorClass;
      message: string;
      stderr: string;
    };

export interface ProviderCommandResolutionOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  pathFs?: PathFs;
}

export interface ProviderInvocation {
  command: string;
  args: string[];
  shell?: boolean;
  windowsVerbatimArguments?: boolean;
}

export interface ProviderInvocationInput {
  provider: AdapterProvider;
  command: string;
  args: string[];
  opts?: ProviderCommandResolutionOptions;
}

export interface ProviderProbeOptions extends ProviderCommandResolutionOptions {
  runProbe?: (input: ProviderProbeInput) => { status: number | null };
}

export interface ProviderProbeInput {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  options: ProviderProbeSpawnOptions;
}

export interface ProviderProbeSpawnOptions {
  env: NodeJS.ProcessEnv;
  stdio: "ignore";
  shell: boolean;
  windowsVerbatimArguments: boolean;
  windowsHide: true;
}

export function providerAvailable(provider: AdapterProvider, mode: ExecutionMode): boolean {
  if (provider === "claude") return mode === "claude-only" || mode === "hybrid";
  return mode === "codex-only" || mode === "hybrid";
}

export { compareLenientVersion, newestVersioned, type VersionedCandidate };

function newestExisting(paths: string[]): string | null {
  const existing = paths.filter((p) => existsSync(p));
  return existing.length > 0 ? (existing.sort().at(-1) ?? null) : null;
}

function firstOnPath(command: string, opts: ProviderCommandResolutionOptions = {}): string | null {
  return findOnPath({
    command,
    env: opts.env ?? process.env,
    platform: opts.platform ?? process.platform,
    fs: opts.pathFs,
  });
}

export function resolveClaudeNativeCommand(
  opts: ProviderCommandResolutionOptions = {},
): string | null {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const explicit = env.UT_TDD_CLAUDE_BIN;
  if (explicit && existsSync(explicit)) return explicit;

  if (platform === "win32") {
    const appData =
      env.APPDATA ?? (env.USERPROFILE ? join(env.USERPROFILE, "AppData", "Roaming") : null);
    const appDataRoot = appData ? join(appData, "Claude", "claude-code") : null;
    const appDataCandidates: VersionedCandidate[] =
      appDataRoot && existsSync(appDataRoot)
        ? readdirSync(appDataRoot).map((version) => ({
            path: join(appDataRoot, version, "claude.exe"),
            version,
          }))
        : [];

    const home = env.USERPROFILE ?? env.HOME;
    const vscodeRoot = home ? join(home, ".vscode", "extensions") : null;
    const vscodePrefix = "anthropic.claude-code-";
    const vscodeCandidates: VersionedCandidate[] =
      vscodeRoot && existsSync(vscodeRoot)
        ? readdirSync(vscodeRoot)
            .filter((name) => name.startsWith(vscodePrefix))
            .map((name) => ({
              path: join(vscodeRoot, name, "resources", "native-binary", "claude.exe"),
              version: name.slice(vscodePrefix.length),
            }))
        : [];

    const native = newestVersioned([...appDataCandidates, ...vscodeCandidates]);
    if (native) return native;
  }

  return firstOnPath("claude", opts);
}

export function resolveCodexNativeCommand(
  opts: ProviderCommandResolutionOptions = {},
): string | null {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const explicit = env.UT_TDD_CODEX_BIN;
  if (explicit && existsSync(explicit)) return explicit;

  if (platform === "win32") {
    const appData =
      env.APPDATA ?? (env.USERPROFILE ? join(env.USERPROFILE, "AppData", "Roaming") : null);
    const npmRoot = appData ? join(appData, "npm") : null;
    const appDataCandidates = npmRoot
      ? [join(npmRoot, "codex.exe"), join(npmRoot, "codex.cmd")]
      : [];
    const native = newestExisting(appDataCandidates);
    if (native) return native;
  }

  return firstOnPath("codex", opts);
}

export function resolveProviderCommand(
  provider: AdapterProvider,
  plannedCommand: string,
  opts: ProviderCommandResolutionOptions = {},
): string {
  if (provider === "claude") return resolveClaudeNativeCommand(opts) ?? plannedCommand;
  return resolveCodexNativeCommand(opts) ?? plannedCommand;
}

function isWindowsCommandScript(command: string): boolean {
  return /\.(cmd|bat)$/i.test(command);
}

function windowsCommandProcessor(opts: ProviderCommandResolutionOptions = {}): string {
  const env = opts.env ?? process.env;
  return env.ComSpec ?? win32.join(env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
}

const CMD_TOKEN_PERCENT_MESSAGE = "provider_cmd_token_percent_forbidden";

function quoteCmdToken(arg: string): string {
  return `"${arg.replace(/"/g, '""')}"`;
}

export function buildProviderInvocation(input: ProviderInvocationInput): ProviderInvocation {
  const { provider, args, opts = {} } = input;
  const platform = opts.platform ?? process.platform;
  // 解決できなければ素の名前を起動に使わない (L6 provider-command-resolution §3)。
  const resolved =
    provider === "claude" ? resolveClaudeNativeCommand(opts) : resolveCodexNativeCommand(opts);
  if (resolved === null) throw new Error("provider_command_unresolved");
  if (platform === "win32" && isWindowsCommandScript(resolved)) {
    // cmd.exe は引用符内でも %VAR% を展開するため、quote / join より前に拒否する。
    if ([resolved, ...args].some((token) => token.includes("%"))) {
      throw new Error(CMD_TOKEN_PERCENT_MESSAGE);
    }
    const innerCommand = [quoteCmdToken(resolved), ...args.map(quoteCmdToken)].join(" ");
    return {
      command: windowsCommandProcessor(opts),
      args: ["/d", "/s", "/c", `"${innerCommand}"`],
      shell: false,
      windowsVerbatimArguments: true,
    };
  }
  return { command: resolved, args, shell: false };
}

export function normalizeProviderEffort(
  provider: AdapterProvider,
  effort: string | undefined,
): string | undefined {
  if (!effort) return effort;
  if (provider === "claude") {
    if (effort === "middle") return "medium";
    if (effort === "xhigh") return "high";
    return effort;
  }
  // codex: repo 語彙 "middle" を codex config 語彙 "medium" へ正規化
  // (~/.codex/config.toml model_reasoning_effort の実キー、PLAN-L7-255 PY-2)。
  if (provider === "codex" && effort === "middle") return "medium";
  return effort;
}

export function isProviderCommandSpawnable(
  provider: AdapterProvider,
  opts: ProviderProbeOptions = {},
): boolean {
  const env = opts.env ?? process.env;
  const runProbe =
    opts.runProbe ??
    ((input: ProviderProbeInput) => spawnSync(input.command, input.args, input.options));
  try {
    const invocation = buildProviderInvocation({
      provider,
      command: provider,
      args: ["--version"],
      opts,
    });
    const probeOptions: ProviderProbeSpawnOptions = {
      env,
      stdio: "ignore",
      shell: invocation.shell ?? false,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments ?? false,
      windowsHide: true,
    };
    return (
      runProbe({
        command: invocation.command,
        args: invocation.args,
        env,
        options: probeOptions,
      }).status === 0
    );
  } catch {
    return false;
  }
}

function invalidInputDiagnostic(intent: AdapterIntent): string | undefined {
  if (intent.model !== undefined && !modelOverrideSchema.safeParse(intent.model).success) {
    return "provider_model_invalid";
  }
  if (intent.effort !== undefined && !reasoningEffortSchema.safeParse(intent.effort).success) {
    return "provider_effort_invalid";
  }
  return undefined;
}

export function buildAdapterPlan(intent: AdapterIntent, mode: ExecutionMode): AdapterPlan {
  const unresolved =
    intent.provider === "codex" && intent.execute && !intent.resolvedModel
      ? "codex_model_unresolved"
      : undefined;
  const invalid = invalidInputDiagnostic(intent) ?? unresolved;
  if (invalid) {
    return {
      provider: intent.provider,
      available: false,
      command: intent.provider,
      args: [],
      stdin: formatAdapterPrompt(intent.task, intent.contextInjection),
      dry_run: !intent.execute,
      plan_id: intent.planId,
      model: intent.model,
      effort: intent.effort,
      context_injection: intent.contextInjection,
      messages: [invalid],
    };
  }
  const available = providerAvailable(intent.provider, mode);
  const isCodex = intent.provider === "codex";
  const providerEffort = normalizeProviderEffort(intent.provider, intent.effort);
  const model = (isCodex ? intent.resolvedModel : undefined) ?? intent.model;
  // Current contract: both providers receive task text via stdin. Args carry only
  // fixed flags, model/effort metadata, and provider-specific stdin sentinels.
  // Codex uses `codex exec -`; Claude uses `claude --print --input-format text`.
  // In both cases, the user task remains in stdin instead of argv.
  const args = isCodex
    ? [
        CODEX_STDIN_ARGS[0],
        ...(CODEX_WORKSPACE_WRITE_ROLES.has(intent.role) ? ["--sandbox", "workspace-write"] : []),
        ...(model ? [CODEX_MODEL_FLAG, model] : []),
        // effort を argv へ貫通 (A-183 PY-2 是正、実機裏取り 2026-07-16:
        // codex-cli 0.144.1 で `-c model_reasoning_effort=low` および `=xhigh`
        // (mini ladder base) の受理を確認)
        ...(providerEffort ? ["-c", `model_reasoning_effort=${providerEffort}`] : []),
        CODEX_STDIN_ARGS[1],
      ]
    : [
        ...CLAUDE_STDIN_ARGS,
        ...(intent.model ? [CLAUDE_MODEL_FLAG, intent.model] : []),
        ...(providerEffort ? [CLAUDE_EFFORT_FLAG, providerEffort] : []),
      ];
  return {
    provider: intent.provider,
    available,
    command: isCodex ? "codex" : "claude",
    args,
    stdin: formatAdapterPrompt(intent.task, intent.contextInjection),
    ...(intent.provider === "claude" && providerEffort
      ? { env: { [CLAUDE_EFFORT_ENV]: providerEffort } }
      : {}),
    dry_run: !intent.execute,
    plan_id: intent.planId,
    model,
    effort: providerEffort,
    context_injection: intent.contextInjection,
    messages: available
      ? [intent.execute ? ADAPTER_AVAILABLE_MESSAGE : ADAPTER_DRY_RUN_MESSAGE]
      : [unavailableProviderMessage(intent.provider, mode)],
  };
}

function bufferToString(value: string | Buffer | null | undefined): string {
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return value ?? "";
}

export function normalizeInvokeResult(plan: AdapterPlan, run: ProviderRunResult): InvokeResult {
  const stderr = bufferToString(run.stderr);
  if (run.error) {
    return {
      ok: false,
      provider: plan.provider,
      plan_id: plan.plan_id,
      command: plan.command,
      args: plan.args,
      exit_code: run.status,
      signal: run.signal ?? null,
      error_class: "provider_error",
      message: String(run.error),
      stderr,
    };
  }
  if (run.status !== 0) {
    return {
      ok: false,
      provider: plan.provider,
      plan_id: plan.plan_id,
      command: plan.command,
      args: plan.args,
      exit_code: run.status,
      signal: run.signal ?? null,
      error_class: "provider_error",
      message: stderr.trim() || `${plan.provider} exited with status ${run.status ?? "null"}`,
      stderr,
    };
  }
  const output = bufferToString(run.stdout).trim();
  if (!output) {
    return {
      ok: false,
      provider: plan.provider,
      plan_id: plan.plan_id,
      command: plan.command,
      args: plan.args,
      exit_code: run.status,
      signal: run.signal ?? null,
      error_class: "malformed_output",
      message: "provider returned success without output",
      stderr,
    };
  }
  return {
    ok: true,
    provider: plan.provider,
    plan_id: plan.plan_id,
    command: plan.command,
    args: plan.args,
    exit_code: run.status,
    output,
    stderr,
  };
}

function formatAdapterPrompt(task: string, injection?: AdapterContextInjection): string {
  const required = injection?.required_paths ?? [];
  const optional = injection?.optional_paths ?? [];
  if (required.length === 0 && optional.length === 0) return task;
  return [
    task,
    "",
    ADAPTER_CONTEXT_HEADER,
    ...required.map((path) => `- ${REQUIRED_SKILL_LABEL}: ${path}`),
    ...optional.map((path) => `- ${OPTIONAL_SKILL_LABEL}: ${path}`),
  ].join("\n");
}
