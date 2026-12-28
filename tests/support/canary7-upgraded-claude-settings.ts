import { previousGuardBootstrapHookArgs } from "../../src/lint/project-hook.ts";
import { canary7SettingsRaw } from "./canary7-claude-settings.ts";

const canary11Entry = (
  id: "agent-guard" | "work-guard",
  matcher: string,
  statusMessage: string,
): string =>
  JSON.stringify(
    {
      matcher,
      hooks: [
        {
          type: "command",
          command: "node",
          statusMessage,
          timeout: 60,
          args: previousGuardBootstrapHookArgs(id),
          onFailure: "block",
        },
      ],
    },
    null,
    2,
  ).replaceAll("\n", "\n      ");

// canary.7 settings after the canary.11 migration (#2317). The bytes equal the file that the published
// canary.7 and canary.11 Packs left when run in that order (SHA-256:
// b7aec2374b31c5eee9efe235e2c1967882722fea2dfc0a62d31b7049c3b5ecc2). canary.12 to canary.14 then
// moved only the work-guard entry.
export const canary7UpgradedSettingsRaw = [
  canary7SettingsRaw.slice(0, canary7SettingsRaw.indexOf("      {")),
  "      ",
  canary11Entry("agent-guard", "Agent|Task", "agent-guard: subagent allowlist/model enforcement"),
  ",\n      ",
  canary11Entry("work-guard", "Edit|Write|MultiEdit", "work-guard: foreign edit protection"),
  canary7SettingsRaw.slice(canary7SettingsRaw.indexOf('\n    ],\n    "SessionStart"')),
].join("");
