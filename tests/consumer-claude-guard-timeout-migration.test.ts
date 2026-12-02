import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { guardBootstrapHookArgs, hookTimeoutSeconds } from "../src/lint/project-hook.ts";
import { migrateCanary7ClaudeGuards } from "../src/setup/consumer-claude-guard-migration.ts";

import canary10Fixture from "./fixtures/consumer-claude-settings-canary10-real.json" with {
  type: "json",
};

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

type RealSettings = { hooks: Record<string, Array<{ hooks: Array<{ timeout: number }> }>> };

it("CANDIDATE-U-GUARDTIMEOUT-005: the real canary.10 settings move both stock guards and nothing else", () => {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-guard-timeout-"));
  roots.push(root);
  mkdirSync(join(root, ".claude"));
  const path = join(root, ".claude", "settings.json");
  writeFileSync(path, canary10Settings);
  expect(migrateCanary7ClaudeGuards(root)).toBe(true);

  const expected = JSON.parse(canary10Settings) as RealSettings;
  const [agentGuard, workGuard] = expected.hooks.PreToolUse;
  if (agentGuard === undefined || workGuard === undefined) throw new Error("fixture shape");
  const agentHook = agentGuard.hooks[0];
  const workHook = workGuard.hooks[0];
  if (agentHook === undefined || workHook === undefined) throw new Error("fixture shape");
  expect([agentHook.timeout, workHook.timeout]).toEqual([5, 5]);
  agentHook.timeout = hookTimeoutSeconds("agent-guard");
  workHook.timeout = hookTimeoutSeconds("work-guard");
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(expected);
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
