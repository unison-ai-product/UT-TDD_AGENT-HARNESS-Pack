import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as projectHook from "../src/lint/project-hook.ts";
import { BUILTIN_GITHUB_TEMPLATES } from "../src/setup/templates.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

type Hook = {
  async?: unknown;
  asyncRewake?: unknown;
  args?: string[];
  command?: string;
  onFailure?: string;
  timeout?: unknown;
  type?: string;
};
type HookEntry = { hooks?: Hook[]; matcher?: string };
type HookSettings = { hooks?: Record<string, HookEntry[]> };
type HookId =
  | "agent-guard"
  | "work-guard"
  | "session-start"
  | "post-tool-use"
  | "session-summary"
  | "claude-memory-wake"
  | "subagent-stop";
type TimeoutLookup = (id: string) => number;
type HookRecord = { event: string; id: HookId | undefined; hook: Hook };

const literalBudgets: ReadonlyArray<readonly [HookId, number]> = [
  ["agent-guard", 60],
  ["work-guard", 60],
  ["session-start", 60],
  ["post-tool-use", 60],
  ["session-summary", 60],
  ["claude-memory-wake", 930],
  ["subagent-stop", 5],
];
const claudeIds: readonly HookId[] = literalBudgets.map(([id]) => id);
const codexIds: readonly HookId[] = [
  "agent-guard",
  "work-guard",
  "session-start",
  "post-tool-use",
  "session-summary",
];
const sourceSnapshotRoot = headSnapshotRoot();
const claudeMirror = readFileSync(
  join(sourceSnapshotRoot, "docs/templates/adapter/.claude/settings.json"),
  "utf8",
);
const codexMirror = readFileSync(
  join(sourceSnapshotRoot, "docs/templates/adapter/.codex/hooks.json"),
  "utf8",
);
const sourceClaude = readFileSync(join(sourceSnapshotRoot, ".claude/settings.json"), "utf8");
const sourceCodex = readFileSync(join(sourceSnapshotRoot, ".codex/hooks.json"), "utf8");
const mirrorInstructions = readFileSync(
  join(sourceSnapshotRoot, "docs/templates/adapter/.claude/CLAUDE.md"),
  "utf8",
);
const generatedClaudeInstructions = BUILTIN_GITHUB_TEMPLATES["adapter/.claude/CLAUDE.md"];

function settingsFrom(source: string): HookSettings {
  const settings = JSON.parse(source) as HookSettings;
  expect(settings).toBeTypeOf("object");
  expect(settings.hooks).toBeTypeOf("object");
  return settings;
}

function hookId(event: string, entry: HookEntry, hook: Hook): HookId | undefined {
  const command = [hook.command ?? "", ...(hook.args ?? [])].join(" ");
  if (event === "PreToolUse") {
    if (command.includes("agent-guard") || entry.matcher === "Agent|Task") return "agent-guard";
    if (command.includes("work-guard") || entry.matcher === "Edit|Write|MultiEdit")
      return "work-guard";
  }
  if (event === "SessionStart") return "session-start";
  if (event === "PostToolUse") return "post-tool-use";
  if (event === "Stop" && command.includes("claude-memory-wake")) return "claude-memory-wake";
  if (event === "Stop" && command.includes("summary")) return "session-summary";
  if (event === "SubagentStop") return "subagent-stop";
  return undefined;
}

function hookRecords(source: string): HookRecord[] {
  const settings = settingsFrom(source);
  return Object.entries(settings.hooks ?? {}).flatMap(([event, entries]) =>
    entries.flatMap((entry) =>
      (entry.hooks ?? []).map((hook) => ({ event, id: hookId(event, entry, hook), hook })),
    ),
  );
}

function expectOneHook(records: HookRecord[], id: HookId, timeout: number): Hook {
  const matching = records.filter((record) => record.id === id);
  expect(matching).toHaveLength(1);
  const hook = matching[0]?.hook;
  expect(hook?.timeout).toBeTypeOf("number");
  expect(hook?.timeout).toBe(timeout);
  return hook ?? {};
}

function expectStaticBudgets(
  source: string,
  provider: "claude" | "codex",
  isSource: boolean,
): void {
  const records = hookRecords(source);
  const ids = (provider === "claude" ? claudeIds : codexIds).filter(
    (id) => isSource || id !== "session-start",
  );
  for (const id of ids) {
    const timeout =
      isSource && id === "session-start"
        ? 60
        : (literalBudgets.find(([candidate]) => candidate === id)?.[1] ?? 0);
    expectOneHook(records, id, timeout);
  }

  const guards = records.filter((record) => record.event === "PreToolUse");
  expect(guards).toHaveLength(2);
  if (provider === "claude") {
    for (const { hook } of guards.filter(({ hook }) => hook.onFailure === "block")) {
      expect(hook.timeout).toBe(60);
    }
  } else {
    for (const { hook } of guards) expect(hook.timeout).toBe(60);
  }
}

function expectNoAsyncHooks(source: string): void {
  for (const { hook } of hookRecords(source)) expect(hook.async).not.toBe(true);
}

const guardTimeoutGuidance = [
  "## Guard hook timeouts",
  "",
  "- A guard hook (agent-guard / work-guard) that times out blocks the tool call because the machine is overloaded; the timeout is not a guard verdict.",
  "- Do not repeat the same tool call while the machine is overloaded. Each retry starts another Node process and adds load.",
  '- Check the load first: if `node -e "1"` takes more than 1 second, wait for the load to drop or stop unrelated heavy processes, then retry once.',
  "- If work-guard blocks a file that this session created after a recording hook timed out, confirm with `git status` and `git log` that the file is this session's own before asking the user for the foreign-edit override.",
].join("\n");

function managedInstructions(source: string): string {
  const normalized = source.replaceAll("\r\n", "\n");
  const start = "<!-- UT-TDD:managed:start -->";
  const end = "<!-- UT-TDD:managed:end -->";
  const startIndex = normalized.indexOf(start);
  const endIndex = normalized.indexOf(end, startIndex + start.length);
  expect(startIndex).toBeGreaterThanOrEqual(0);
  expect(endIndex).toBeGreaterThan(startIndex);
  return normalized.slice(startIndex + start.length, endIndex);
}

describe("hook timeout budget", () => {
  it("CANDIDATE-U-HOOKBUDGET-001: REQUIRED exposes literal per-hook timeout budgets", () => {
    const timeoutLookup = (projectHook as unknown as { hookTimeoutSeconds?: unknown })
      .hookTimeoutSeconds;
    expect(timeoutLookup).toBeTypeOf("function");
    if (typeof timeoutLookup !== "function") return;
    const lookup = timeoutLookup as TimeoutLookup;

    expect(literalBudgets.map(([id]) => lookup(id))).toEqual([60, 60, 60, 60, 60, 930, 5]);
    expect(() => lookup("no-such-hook")).toThrow("unknown required project hook id");
  });

  it("CANDIDATE-U-HOOKBUDGET-002: generated Claude hook timeouts follow their hook IDs", () => {
    const timeoutLookup = (projectHook as unknown as { hookTimeoutSeconds?: unknown })
      .hookTimeoutSeconds;
    expect(timeoutLookup).toBeTypeOf("function");
    if (typeof timeoutLookup !== "function") return;
    const records = hookRecords(BUILTIN_GITHUB_TEMPLATES["adapter/.claude/settings.json"]);
    expect(records.every(({ id }) => id !== undefined)).toBe(true);
    expect(records.map(({ id }) => id).sort()).toEqual([...claudeIds].sort());
    for (const { id, hook } of records) {
      if (!id) continue;
      expect(hook.timeout).toBeTypeOf("number");
      expect(hook.timeout).toBe((timeoutLookup as TimeoutLookup)(id));
    }
  });

  it("CANDIDATE-U-HOOKBUDGET-003: generated Codex hook timeouts follow their hook IDs", () => {
    const timeoutLookup = (projectHook as unknown as { hookTimeoutSeconds?: unknown })
      .hookTimeoutSeconds;
    expect(timeoutLookup).toBeTypeOf("function");
    if (typeof timeoutLookup !== "function") return;
    const records = hookRecords(BUILTIN_GITHUB_TEMPLATES["adapter/.codex/hooks.json"]);
    expect(records.every(({ id }) => id !== undefined)).toBe(true);
    expect(records.map(({ id }) => id).sort()).toEqual([...codexIds].sort());
    for (const { id, hook } of records) {
      if (!id) continue;
      expect(hook.timeout).toBeTypeOf("number");
      expect(hook.timeout).toBe((timeoutLookup as TimeoutLookup)(id));
    }
  });

  it("CANDIDATE-U-HOOKBUDGET-004: Claude mirror guard and recording budgets are literal", () => {
    expectStaticBudgets(claudeMirror, "claude", false);
    const records = hookRecords(claudeMirror);
    expectOneHook(records, "claude-memory-wake", 930);
    expectOneHook(records, "subagent-stop", 5);
  });

  it("CANDIDATE-U-HOOKBUDGET-005: Codex mirror guard and recording budgets are literal", () => {
    expectStaticBudgets(codexMirror, "codex", false);
  });

  it("CANDIDATE-U-HOOKBUDGET-006: source Claude budgets set SessionStart to 60 seconds", () => {
    expectStaticBudgets(sourceClaude, "claude", true);
  });

  it("CANDIDATE-U-HOOKBUDGET-007: source Codex budgets set SessionStart to 60 seconds", () => {
    expectStaticBudgets(sourceCodex, "codex", true);
  });

  it("CANDIDATE-U-HOOKBUDGET-008: six hook settings surfaces do not enable async hooks", () => {
    for (const source of [
      BUILTIN_GITHUB_TEMPLATES["adapter/.claude/settings.json"],
      BUILTIN_GITHUB_TEMPLATES["adapter/.codex/hooks.json"],
      claudeMirror,
      codexMirror,
      sourceClaude,
      sourceCodex,
    ]) {
      expectNoAsyncHooks(source);
    }
  });

  it("CANDIDATE-U-HOOKBUDGET-009: generated adapter instructions include the managed guidance", () => {
    expect(managedInstructions(generatedClaudeInstructions)).toContain(guardTimeoutGuidance);
  });

  it("CANDIDATE-U-HOOKBUDGET-010: mirror adapter instructions include the managed guidance", () => {
    expect(managedInstructions(mirrorInstructions)).toContain(guardTimeoutGuidance);
  });
});
