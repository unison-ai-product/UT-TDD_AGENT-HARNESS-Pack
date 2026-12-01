import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { guardBootstrapHookArgs, hookTimeoutSeconds } from "../src/lint/project-hook.ts";
import { migrateCanary7ClaudeGuards } from "../src/setup/consumer-claude-guard-migration.ts";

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
