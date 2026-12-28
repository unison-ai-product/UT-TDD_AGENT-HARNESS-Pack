import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { checkSetupSmoke } from "../src/doctor/setup-smoke.ts";
import {
  guardBootstrapHookArgs,
  hookTimeoutSeconds,
  previousGuardBootstrapHookArgs,
} from "../src/lint/project-hook.ts";
import { migrateCanary7ClaudeGuards } from "../src/setup/consumer-claude-guard-migration.ts";
import canary10Fixture from "./fixtures/consumer-claude-settings-canary10-real.json" with {
  type: "json",
};
import canary11Fixture from "./fixtures/consumer-claude-settings-canary11-real.json" with {
  type: "json",
};
import { canary7SettingsRaw } from "./support/canary7-claude-settings.ts";
import { canary7UpgradedSettingsRaw } from "./support/canary7-upgraded-claude-settings.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const guards = [
  ["agent-guard", "Agent|Task", "agent-guard: subagent allowlist/model enforcement"],
  ["work-guard", "Edit|Write|MultiEdit", "work-guard: foreign edit protection"],
] as const;

type GuardId = (typeof guards)[number][0];

function entry(id: GuardId, timeout: number, extra: Record<string, unknown> = {}) {
  const [, matcher, statusMessage] = guards.find(([guardId]) => guardId === id) ?? guards[0];
  return {
    matcher,
    hooks: [
      {
        type: "command",
        command: "node",
        timeout,
        statusMessage,
        args: guardBootstrapHookArgs(id),
        onFailure: "block",
        ...extra,
      },
    ],
  };
}

function setup(preToolUse: unknown[]): { root: string; path: string; raw: string } {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-guard-timeout-"));
  roots.push(root);
  mkdirSync(join(root, ".claude"));
  const path = join(root, ".claude", "settings.json");
  const raw = `${JSON.stringify({ hooks: { PreToolUse: preToolUse } }, null, 2)}\n`;
  writeFileSync(path, raw);
  return { root, path, raw };
}

function timeouts(path: string): number[] {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as {
    hooks: { PreToolUse: Array<{ hooks: Array<{ timeout: number }> }> };
  };
  return parsed.hooks.PreToolUse.map((item) => item.hooks[0]?.timeout ?? -1);
}

it("CANDIDATE-U-GUARDTIMEOUT-001: canary.8+ stock guards at the old default move to the budget", () => {
  const { root, path } = setup([entry("agent-guard", 5), entry("work-guard", 5)]);
  expect(migrateCanary7ClaudeGuards(root)).toBe(true);
  expect(timeouts(path)).toEqual([
    hookTimeoutSeconds("agent-guard"),
    hookTimeoutSeconds("work-guard"),
  ]);
  const parsed = JSON.parse(readFileSync(path, "utf8")) as {
    hooks: { PreToolUse: unknown[] };
  };
  expect(parsed.hooks.PreToolUse).toEqual([
    entry("agent-guard", hookTimeoutSeconds("agent-guard")),
    entry("work-guard", hookTimeoutSeconds("work-guard")),
  ]);
});

it("CANDIDATE-U-GUARDTIMEOUT-002: a user-set timeout is preserved while the default one moves", () => {
  const { root, path } = setup([entry("agent-guard", 17), entry("work-guard", 5)]);
  expect(migrateCanary7ClaudeGuards(root)).toBe(true);
  expect(timeouts(path)).toEqual([17, hookTimeoutSeconds("work-guard")]);
});

it("CANDIDATE-U-GUARDTIMEOUT-003: already-migrated settings are left byte-identical", () => {
  const { root, path, raw } = setup([
    entry("agent-guard", hookTimeoutSeconds("agent-guard")),
    entry("work-guard", hookTimeoutSeconds("work-guard")),
  ]);
  expect(migrateCanary7ClaudeGuards(root)).toBe(false);
  expect(readFileSync(path, "utf8")).toBe(raw);
});

it("CANDIDATE-U-GUARDTIMEOUT-004: a guard with an extra user field is not rewritten", () => {
  const { root, path, raw } = setup([entry("agent-guard", 5, { env: { A: "1" } })]);
  expect(migrateCanary7ClaudeGuards(root)).toBe(false);
  expect(readFileSync(path, "utf8")).toBe(raw);
});

// Real .claude/settings.json produced by the published canary.10 Pack asset (setup --solo).
// canary.8/9/10 templates carry the same stock guard entries (checked against each tag's
// src/setup/templates.ts), so this one file stands for all three.
const canary10Settings = `${JSON.stringify(canary10Fixture, null, 2)}
`;

type RealHook = { timeout: number; args: string[]; [key: string]: unknown };
type RealSettingsFull = { hooks: { PreToolUse: Array<{ hooks: RealHook[] }> } };

function writeSettings(text: string): { root: string; path: string } {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-guard-timeout-"));
  roots.push(root);
  mkdirSync(join(root, ".claude"));
  const path = join(root, ".claude", "settings.json");
  writeFileSync(path, text);
  return { root, path };
}

function guardHooks(settings: unknown): [RealHook, RealHook] {
  const [agentGuard, workGuard] = (settings as RealSettingsFull).hooks.PreToolUse;
  const agentHook = agentGuard?.hooks[0];
  const workHook = workGuard?.hooks[0];
  if (agentHook === undefined || workHook === undefined) throw new Error("fixture shape");
  return [agentHook, workHook];
}

// A Pack-generated settings file must become the current registration: the guards move to the
// current bootstrap and the budget, and nothing else in the file changes.
function expectMigratesToCurrent(text: string, fromTimeout: number): void {
  const { root, path } = writeSettings(text);
  const [agentBefore, workBefore] = guardHooks(JSON.parse(text));
  expect([agentBefore.timeout, workBefore.timeout]).toEqual([fromTimeout, fromTimeout]);
  expect(agentBefore.args).toEqual([...previousGuardBootstrapHookArgs("agent-guard")]);
  expect(workBefore.args).toEqual([...previousGuardBootstrapHookArgs("work-guard")]);
  expect(migrateCanary7ClaudeGuards(root)).toBe(true);

  const expected = JSON.parse(text) as unknown;
  const [agentHook, workHook] = guardHooks(expected);
  agentHook.timeout = hookTimeoutSeconds("agent-guard");
  agentHook.args = [...guardBootstrapHookArgs("agent-guard")];
  workHook.timeout = hookTimeoutSeconds("work-guard");
  workHook.args = [...guardBootstrapHookArgs("work-guard")];
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(expected);
  expect(migrateCanary7ClaudeGuards(root)).toBe(false);
}

it("CANDIDATE-U-GUARDTIMEOUT-005: the real canary.10 settings move both stock guards to the current registration and nothing else", () => {
  expectMigratesToCurrent(canary10Settings, 5);
});

const canary11Settings = `${JSON.stringify(canary11Fixture, null, 2)}
`;

function claudeHookFindings(text: string): string[] {
  const result = checkSetupSmoke({
    repoRoot: "/consumer",
    readText: (path) => (path.endsWith("settings.json") ? text : null),
  });
  return result.messages.filter((message) => message.includes("missing claude-hook:"));
}

it("CANDIDATE-U-GUARDTIMEOUT-007: the real canary.11 settings (timeout 60, previous bootstrap) move to the current registration and setup-smoke accepts them", () => {
  expect(claudeHookFindings(canary11Settings).length).toBeGreaterThan(0);
  expectMigratesToCurrent(canary11Settings, 60);
  const migrated = writeSettings(canary11Settings);
  migrateCanary7ClaudeGuards(migrated.root);
  expect(claudeHookFindings(readFileSync(migrated.path, "utf8"))).toEqual([]);
});

it("CANDIDATE-U-GUARDTIMEOUT-008: a guard whose bootstrap the user edited is not rewritten while the other stock guard is", () => {
  const edited = JSON.parse(canary11Settings) as RealSettingsFull;
  const [agentHook] = guardHooks(edited);
  agentHook.args = [agentHook.args[0] ?? "-e", `${agentHook.args[1]};`, ...agentHook.args.slice(2)];
  const text = `${JSON.stringify(edited, null, 2)}
`;
  const { root, path } = writeSettings(text);
  expect(migrateCanary7ClaudeGuards(root)).toBe(true);
  const [agentAfter, workAfter] = guardHooks(JSON.parse(readFileSync(path, "utf8")));
  expect(agentAfter).toEqual(agentHook);
  expect(workAfter.args).toEqual([...guardBootstrapHookArgs("work-guard")]);
});

it("CANDIDATE-U-GUARDTIMEOUT-009: a user-set timeout on the previous bootstrap keeps the whole entry", () => {
  const custom = JSON.parse(canary11Settings) as RealSettingsFull;
  const [agentHook, workHook] = guardHooks(custom);
  agentHook.timeout = 17;
  workHook.timeout = 17;
  const text = `${JSON.stringify(custom, null, 2)}
`;
  const { root, path } = writeSettings(text);
  expect(migrateCanary7ClaudeGuards(root)).toBe(false);
  expect(readFileSync(path, "utf8")).toBe(text);
});

it("CANDIDATE-U-GUARDTIMEOUT-006: the legacy canary.7 argv shape with the canary.8+ message is not a published form and is kept", () => {
  const mixed = {
    matcher: "Agent|Task",
    hooks: [
      {
        type: "command",
        command: "node",
        timeout: 5,
        statusMessage: "agent-guard: generic subagent type and model check",
        args: [".ut-tdd/bin/ut-tdd.mjs", "hook", "agent-guard"],
        blockOnFailure: true,
      },
    ],
  };
  const { root, path, raw } = setup([mixed]);
  expect(migrateCanary7ClaudeGuards(root)).toBe(false);
  expect(readFileSync(path, "utf8")).toBe(raw);
});

const canary7AgentMessage = "agent-guard: subagent allowlist/model enforcement";

function canary11WithCanary7Message(agentTimeout: number): string {
  const settings = JSON.parse(canary11Settings) as RealSettingsFull;
  const [agentHook] = guardHooks(settings);
  agentHook.statusMessage = canary7AgentMessage;
  agentHook.timeout = agentTimeout;
  return `${JSON.stringify(settings, null, 2)}
`;
}

it("CANDIDATE-U-GUARDTIMEOUT-010: the canary.7 agent-guard message on the previous bootstrap at 60, which the canary.11 migration wrote, moves and keeps its message", () => {
  const text = canary11WithCanary7Message(60);
  expectMigratesToCurrent(text, 60);
  const { root, path } = writeSettings(text);
  migrateCanary7ClaudeGuards(root);
  const [agentAfter] = guardHooks(JSON.parse(readFileSync(path, "utf8")));
  expect(agentAfter.statusMessage).toBe(canary7AgentMessage);
});

it("CANDIDATE-U-GUARDTIMEOUT-011: canary.7 settings upgraded through canary.11 and canary.14 move to the current registration and setup-smoke accepts them", () => {
  expect(claudeHookFindings(canary7UpgradedSettingsRaw).length).toBeGreaterThan(0);
  expectMigratesToCurrent(canary7UpgradedSettingsRaw, 60);
  const { root, path } = writeSettings(canary7UpgradedSettingsRaw);
  migrateCanary7ClaudeGuards(root);
  const migrated = readFileSync(path, "utf8");
  expect(claudeHookFindings(migrated)).toEqual([]);
  const afterGuards = (text: string) => text.slice(text.indexOf('\n    ],\n    "SessionStart"'));
  expect(afterGuards(migrated)).toBe(afterGuards(canary7UpgradedSettingsRaw));
  expect(migrateCanary7ClaudeGuards(root)).toBe(false);
  expect(readFileSync(path, "utf8")).toBe(migrated);
});

it("CANDIDATE-U-GUARDTIMEOUT-012: a user-set timeout on the canary.7 message form is kept while the other stock guard moves", () => {
  const text = canary11WithCanary7Message(17);
  const { root, path } = writeSettings(text);
  expect(migrateCanary7ClaudeGuards(root)).toBe(true);
  const agentEntry = (value: string) =>
    value.slice(value.indexOf('"PreToolUse"'), value.indexOf('"matcher": "Edit|Write|MultiEdit"'));
  const after = readFileSync(path, "utf8");
  expect(agentEntry(after)).toBe(agentEntry(text));
  expect(guardHooks(JSON.parse(after))[1].args).toEqual([...guardBootstrapHookArgs("work-guard")]);
});

it("CANDIDATE-U-GUARDTIMEOUT-013: the legacy canary.7 argv shape at 60 is not a published form, is kept, and stays reported by setup-smoke", () => {
  const settings = JSON.parse(canary7SettingsRaw) as RealSettingsFull;
  for (const hook of guardHooks(settings)) hook.timeout = 60;
  const text = `${JSON.stringify(settings, null, 2)}
`;
  const { root, path } = writeSettings(text);
  expect(migrateCanary7ClaudeGuards(root)).toBe(false);
  expect(readFileSync(path, "utf8")).toBe(text);
  expect(claudeHookFindings(text).length).toBeGreaterThan(0);
});
