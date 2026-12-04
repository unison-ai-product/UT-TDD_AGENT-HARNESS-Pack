import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { invocationEquals, parseHookInvocation } from "./hook-invocation.ts";
import { LEGACY_SOURCE_REPO, PERSONAL_ABSOLUTE_PATH_PATTERN } from "./personal-path.ts";

export interface ProjectHookDoc {
  file: string;
  content: string;
}

export interface ProjectHookViolation {
  file: string;
  hook?: string;
  reason:
    | "missing_settings"
    | "malformed_json"
    | "missing_hook"
    | "missing_project_dir"
    | "shell_form"
    | "missing_on_failure_block"
    | "legacy_block_on_failure"
    | "missing_async_rewake"
    | "tracked_permissions"
    | "forbidden_path";
}

export interface ProjectHookResult {
  checked: number;
  violations: ProjectHookViolation[];
  ok: boolean;
}

interface HookCommand {
  type?: string;
  command?: unknown;
  args?: unknown;
  onFailure?: unknown;
  blockOnFailure?: unknown;
  asyncRewake?: boolean;
}

interface HookEntry {
  matcher?: string;
  hooks?: HookCommand[];
}

interface ClaudeSettings {
  hooks?: Record<string, HookEntry[]>;
  permissions?: unknown;
}

interface RequiredProjectHook {
  id: string;
  event: string;
  matcher?: string;
  commandParts: readonly string[];
  wrapperCommand: string;
  sourceArgs: readonly string[];
  wrapperArgs: readonly string[];
  onFailure?: "block";
  asyncRewake?: boolean;
  timeoutSeconds: number;
}

/**
 * setup が consumer へ生成する wrapper 配線の正規 entrypoint。source 配線
 * (`src/cli.ts` / `.claude/hooks/*.ts` + `$CLAUDE_PROJECT_DIR`) と並ぶ第 2 の受理形式
 * であり、setup templates は必ずこの定数から command を生成する (単一定義源、
 * PLAN-RECOVERY-06: gate 要求と setup 生成物の黙った再乖離を防ぐ)。
 */
export const WRAPPER_CLI = ".ut-tdd/bin/ut-tdd.mjs";

const wrapperCommand = (subcommand: string): string => `node ${WRAPPER_CLI} ${subcommand}`;

const args = (...values: string[]): readonly string[] => values;

export const REQUIRED = [
  {
    id: "agent-guard",
    event: "PreToolUse",
    matcher: "Agent|Task",
    commandParts: [".claude/hooks/agent-guard.ts"],
    wrapperCommand: wrapperCommand("hook agent-guard"),
    sourceArgs: args(`\${CLAUDE_PROJECT_DIR}/.claude/hooks/agent-guard.ts`),
    wrapperArgs: args(WRAPPER_CLI, "hook", "agent-guard"),
    onFailure: "block",
    timeoutSeconds: 60,
  },
  {
    id: "work-guard",
    event: "PreToolUse",
    matcher: "Edit|Write|MultiEdit",
    commandParts: [".claude/hooks/work-guard.ts"],
    wrapperCommand: wrapperCommand("hook work-guard"),
    sourceArgs: args(`\${CLAUDE_PROJECT_DIR}/.claude/hooks/work-guard.ts`),
    wrapperArgs: args(WRAPPER_CLI, "hook", "work-guard"),
    onFailure: "block",
    timeoutSeconds: 60,
  },
  {
    id: "session-start",
    event: "SessionStart",
    commandParts: ["src/cli.ts", "session start"],
    wrapperCommand: wrapperCommand("session start"),
    sourceArgs: args(`\${CLAUDE_PROJECT_DIR}/src/cli.ts`, "session", "start"),
    wrapperArgs: args(WRAPPER_CLI, "session", "start"),
    timeoutSeconds: 60,
  },
  {
    id: "post-tool-use",
    event: "PostToolUse",
    matcher: "Edit|Write|MultiEdit|Bash|PowerShell",
    commandParts: ["src/cli.ts", "hook post-tool-use"],
    wrapperCommand: wrapperCommand("hook post-tool-use"),
    sourceArgs: args(`\${CLAUDE_PROJECT_DIR}/src/cli.ts`, "hook", "post-tool-use"),
    wrapperArgs: args(WRAPPER_CLI, "hook", "post-tool-use"),
    timeoutSeconds: 60,
  },
  {
    id: "session-summary",
    event: "Stop",
    commandParts: ["src/cli.ts", "session summary"],
    wrapperCommand: wrapperCommand("session summary"),
    sourceArgs: args(`\${CLAUDE_PROJECT_DIR}/src/cli.ts`, "session", "summary"),
    wrapperArgs: args(WRAPPER_CLI, "session", "summary"),
    timeoutSeconds: 60,
  },
  {
    id: "claude-memory-wake",
    event: "Stop",
    commandParts: ["src/cli.ts", "hook claude-memory-wake"],
    wrapperCommand: wrapperCommand("hook claude-memory-wake"),
    sourceArgs: args(`\${CLAUDE_PROJECT_DIR}/src/cli.ts`, "hook", "claude-memory-wake"),
    wrapperArgs: args(WRAPPER_CLI, "hook", "claude-memory-wake"),
    asyncRewake: true,
    timeoutSeconds: 930,
  },
  {
    id: "subagent-stop",
    event: "SubagentStop",
    commandParts: ["src/cli.ts", "hook subagent-stop"],
    wrapperCommand: wrapperCommand("hook subagent-stop"),
    sourceArgs: args(`\${CLAUDE_PROJECT_DIR}/src/cli.ts`, "hook", "subagent-stop"),
    wrapperArgs: args(WRAPPER_CLI, "hook", "subagent-stop"),
    timeoutSeconds: 5,
  },
] satisfies readonly RequiredProjectHook[];

/** REQUIRED の id union。typo を compile error にする (module 評価時 throw の回避)。 */
export type RequiredProjectHookId = (typeof REQUIRED)[number]["id"];

export function hookTimeoutSeconds(id: RequiredProjectHookId): number {
  const entry = REQUIRED.find((required) => required.id === id);
  if (!entry) throw new Error(`unknown required project hook id: ${id}`);
  return entry.timeoutSeconds;
}

export const GUARD_HOOK_TIMEOUT_GUIDANCE = [
  "",
  "## Guard hook timeouts",
  "",
  "- A guard hook (agent-guard / work-guard) that times out blocks the tool call because the machine is overloaded; the timeout is not a guard verdict.",
  "- Do not repeat the same tool call while the machine is overloaded. Each retry starts another Node process and adds load.",
  '- Check the load first: if `node -e "1"` takes more than 1 second, wait for the load to drop or stop unrelated heavy processes, then retry once.',
  "- If work-guard blocks a file that this session created after a recording hook timed out, confirm with `git status` and `git log` that the file is this session's own before asking the user for the foreign-edit override.",
  "",
].join("\n");

/** setup templates 用: 必須 hook id → 正規 wrapper command (単一定義源)。 */
export function wrapperHookCommand(id: RequiredProjectHookId): string {
  const entry = REQUIRED.find((required) => required.id === id);
  if (!entry) throw new Error(`unknown required project hook id: ${id}`);
  return entry.wrapperCommand;
}

export function wrapperHookArgs(id: RequiredProjectHookId): readonly string[] {
  const entry = REQUIRED.find((required) => required.id === id);
  if (!entry) throw new Error(`unknown required project hook id: ${id}`);
  return entry.wrapperArgs;
}

/**
 * Claude guard preflight for the generated consumer wrapper. This is kept here
 * so setup templates and the project-hook lint accept exactly the same source.
 * Record/session hooks intentionally continue to invoke the launcher directly.
 */
export const MISSING_RUNTIME_GUARD_BOOTSTRAP =
  'const fs=require("node:fs"),path=require("node:path"),cp=require("node:child_process");let root;try{root=fs.realpathSync.native(process.env.CLAUDE_PROJECT_DIR||cp.execFileSync("git",["rev-parse","--show-toplevel"],{encoding:"utf8",windowsHide:true}).trim())}catch{root=path.resolve(process.cwd())}const launcher=path.resolve(root,".ut-tdd","bin","ut-tdd.mjs");if(fs.existsSync(launcher)){const result=cp.spawnSync(process.execPath,[launcher,...process.argv.slice(2)],{cwd:root,stdio:"inherit",windowsHide:true});if(result.error){console.error("consumer_runtime_resolution_denied");process.exit(2)}const code=result.status??1;process.exit(code===78?2:code)}let mainLauncher="<main worktree>/.ut-tdd/bin/ut-tdd.mjs";let mainExplanation=" (resolve <main worktree> from git rev-parse --git-common-dir)";try{const common=path.resolve(root,cp.execFileSync("git",["rev-parse","--git-common-dir"],{cwd:root,encoding:"utf8",windowsHide:true}).trim());mainLauncher=path.join(path.dirname(common),".ut-tdd","bin","ut-tdd.mjs");mainExplanation=""}catch{}const q=String.fromCharCode(34);console.error("consumer_runtime_absent: runtime is missing from this worktree. Run: node "+q+mainLauncher+q+" setup --worktree "+q+root+q+mainExplanation);process.exit(2)';

/**
 * 公開済みの Pack (canary.8 以降) が生成した guard の bootstrap。launcher の終了符号 78 を透過していた
 * (#2152 より前)。consumer の既存の設定を認識する移行 (consumer-claude-guard-migration) が、
 * 現行の bootstrap と並べて受理する。
 */
export const PREVIOUS_GUARD_BOOTSTRAP = MISSING_RUNTIME_GUARD_BOOTSTRAP.replace(
  "process.exit(2)}const code=result.status??1;process.exit(code===78?2:code)}",
  "process.exit(78)}process.exit(result.status??1)}",
);

export type ProjectGuardHookId = "agent-guard" | "work-guard";

/** Claude-only argv used for the two blocking guards; Codex keeps wrapperHookArgs. */
export function guardBootstrapHookArgs(id: ProjectGuardHookId): readonly string[] {
  return ["-e", MISSING_RUNTIME_GUARD_BOOTSTRAP, ...wrapperHookArgs(id)];
}

/** 公開済みの Pack が生成した bootstrap 形式の args (移行が既存の設定を認識するためだけに使う)。 */
export function previousGuardBootstrapHookArgs(id: ProjectGuardHookId): readonly string[] {
  return ["-e", PREVIOUS_GUARD_BOOTSTRAP, ...wrapperHookArgs(id)];
}

const LEGACY_RUNTIME_NAME = ["he", "lix"].join("");
const LEGACY_ENV_PREFIX = ["HE", "LIX_"].join("");
export const FORBIDDEN_PATH_RE = new RegExp(
  [
    LEGACY_SOURCE_REPO,
    `vendor/${LEGACY_RUNTIME_NAME}-source`,
    String.raw`\.${LEGACY_RUNTIME_NAME}`,
    PERSONAL_ABSOLUTE_PATH_PATTERN,
    `${LEGACY_ENV_PREFIX}[A-Z0-9_]*`,
    String.raw`\b${LEGACY_RUNTIME_NAME}\s+(?:codex|claude|plan|gate|handover)\b`,
    `pmo-${LEGACY_RUNTIME_NAME}-`,
  ].join("|"),
  "i",
);

function parseSettings(doc: ProjectHookDoc): ClaudeSettings | null {
  try {
    return JSON.parse(doc.content) as ClaudeSettings;
  } catch {
    return null;
  }
}

function matcherOk(actual: string | undefined, expected: string | undefined): boolean {
  if (!expected) return true;
  return actual === expected;
}

function isSourceForm(hook: HookCommand, required: RequiredProjectHook): boolean {
  // PLAN-L7-462 PR-C: source 配線は node 直起動 (launcher shim 撤去、Bun 撤退 step 1)。
  const invocation = parseHookInvocation(hook);
  return (
    invocation !== null &&
    invocationEquals(invocation, {
      executable: "node",
      args: [...required.sourceArgs],
    })
  );
}

function isWrapperForm(hook: HookCommand, required: RequiredProjectHook): boolean {
  const invocation = parseHookInvocation(hook);
  const args =
    required.id === "agent-guard" || required.id === "work-guard"
      ? guardBootstrapHookArgs(required.id)
      : required.wrapperArgs;
  return (
    invocation !== null &&
    invocationEquals(invocation, {
      executable: "node",
      args: [...args],
    })
  );
}

export function analyzeProjectHooks(docs: ProjectHookDoc[]): ProjectHookResult {
  const violations: ProjectHookViolation[] = [];
  for (const doc of docs) {
    const settings = parseSettings(doc);
    if (!settings) {
      violations.push({ file: doc.file, reason: "malformed_json" });
      continue;
    }
    const hooks = settings.hooks ?? {};
    if (settings.permissions !== undefined) {
      violations.push({ file: doc.file, reason: "tracked_permissions" });
    }
    for (const [event, entries] of Object.entries(hooks)) {
      for (const entry of entries ?? []) {
        for (const hook of entry.hooks ?? []) {
          const invocation = parseHookInvocation(hook);
          if (Object.hasOwn(hook, "blockOnFailure")) {
            violations.push({ file: doc.file, hook: event, reason: "legacy_block_on_failure" });
          }
          if (invocation && FORBIDDEN_PATH_RE.test(invocation.display)) {
            violations.push({ file: doc.file, hook: event, reason: "forbidden_path" });
          }
        }
      }
    }
    for (const required of REQUIRED) {
      const entries = hooks[required.event] ?? [];
      const found = entries.some(
        (entry) =>
          matcherOk(entry.matcher, required.matcher) &&
          (entry.hooks ?? []).some((hook) => {
            return (
              hook.type === "command" &&
              (isSourceForm(hook, required) || isWrapperForm(hook, required))
            );
          }),
      );
      if (!found) {
        violations.push({ file: doc.file, hook: required.event, reason: "missing_hook" });
        continue;
      }

      for (const entry of entries.filter((entry) => matcherOk(entry.matcher, required.matcher))) {
        for (const hook of entry.hooks ?? []) {
          const invocation = parseHookInvocation(hook);
          if (!invocation) continue;
          const sourceForm = isSourceForm(hook, required);
          const wrapperForm = isWrapperForm(hook, required);
          if (!sourceForm && !wrapperForm) continue;
          // wrapper 形式は repo-relative パスで完結するため $CLAUDE_PROJECT_DIR を要求しない
          // (setup 生成 settings.json の正規形、PLAN-RECOVERY-06)。
          if (invocation.serialization !== "exec_args") {
            violations.push({ file: doc.file, hook: required.event, reason: "shell_form" });
          }
          if (
            sourceForm &&
            !invocation.args.some(
              (arg) =>
                arg.includes(`\${CLAUDE_PROJECT_DIR}/`) || arg.includes("$CLAUDE_PROJECT_DIR/"),
            )
          ) {
            violations.push({
              file: doc.file,
              hook: required.event,
              reason: "missing_project_dir",
            });
          }
          if (FORBIDDEN_PATH_RE.test(invocation.display)) {
            violations.push({ file: doc.file, hook: required.event, reason: "forbidden_path" });
          }
          if (required.onFailure && hook.onFailure !== required.onFailure) {
            violations.push({
              file: doc.file,
              hook: required.event,
              reason: "missing_on_failure_block",
            });
          }
          if (required.asyncRewake && hook.asyncRewake !== true) {
            violations.push({
              file: doc.file,
              hook: required.event,
              reason: "missing_async_rewake",
            });
          }
        }
      }
    }
  }
  if (docs.length === 0) {
    violations.push({ file: join(".claude", "settings.json"), reason: "missing_settings" });
  }
  return { checked: docs.length, violations, ok: violations.length === 0 };
}

export function loadProjectHookDocs(repoRoot: string = process.cwd()): ProjectHookDoc[] {
  const target = join(repoRoot, ".claude", "settings.json");
  if (!existsSync(target)) return [];
  return [{ file: join(".claude", "settings.json"), content: readFileSync(target, "utf8") }];
}

export function projectHookMessages(result: ProjectHookResult): string[] {
  if (result.violations.length > 0) {
    const sample = result.violations
      .slice(0, 8)
      .map((v) => `${v.file}${v.hook ? `:${v.hook}` : ""}:${v.reason}`)
      .join(", ");
    return [`project-hook - violation ${result.violations.length} (${sample})`];
  }
  return [`project-hook - OK (checked=${result.checked}, hooks=${REQUIRED.length})`];
}
