import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { replayCanary7ClaudeGuardMigration } from "../src/setup/consumer-claude-guard-migration.ts";
import { canary7SettingsRaw } from "./support/canary7-claude-settings.ts";
import { canary7UpgradedSettingsRaw } from "./support/canary7-upgraded-claude-settings.ts";

const fault = vi.hoisted(() => ({
  edit: undefined as { path: string; content: string } | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    fsyncSync(fd: number) {
      actual.fsyncSync(fd);
      if (fault.edit) {
        const { path, content } = fault.edit;
        fault.edit = undefined;
        actual.writeFileSync(path, content);
      }
    },
  };
});

it.each([
  ["preserves a settings edit after staging the Claude guard replacement", canary7SettingsRaw],
  [
    "CANDIDATE-U-GUARDTIMEOUT-014: preserves a settings edit made while migrating the canary.11-written guards",
    canary7UpgradedSettingsRaw,
  ],
])("%s", (_title, original) => {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-claude-guard-race-"));
  const directory = join(root, ".claude");
  const settings = join(directory, "settings.json");
  mkdirSync(directory);
  writeFileSync(settings, original);

  try {
    const edited = original.replace(/"timeout": \d+/, '"timeout": 17');
    expect(edited).not.toBe(original);
    fault.edit = { path: settings, content: edited };

    expect(() => replayCanary7ClaudeGuardMigration(root)).toThrow(
      /consumer_runtime_indeterminate:settings_migration=.*consumer_runtime_settings_changed/,
    );
    expect(fault.edit).toBeUndefined();
    expect(readFileSync(settings, "utf8")).toBe(edited);
    expect(readdirSync(directory)).toEqual(["settings.json"]);
  } finally {
    fault.edit = undefined;
    unlinkSync(settings);
    rmdirSync(directory);
    rmdirSync(root);
  }
});
