import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import type { GuiCodexModelPorts } from "../../src/runtime/codex-model/gui-lookup.ts";
import type { CodexModelResolution } from "../../src/runtime/codex-model/resolution.ts";
import { checkCodexSpawn } from "../../src/runtime/codex-model/spawn-check.ts";
import type { CodexModelSeries } from "../../src/shared/codex-model-series.ts";
import { NOW, type RecordTable, recordOf } from "./codex-model-fixture.ts";

export const REPO = process.cwd();
/** UserPromptSubmit の入口。`.codex/hooks.json` の呼び出しと一致させる。 */
export const PROMPT_HOOK = "src/runtime/codex-model/prompt-hook.ts";
export const MATCHER = "collaborationspawn_agent|spawn_agent|spawn_agents_on_csv";
export const LATEST: Readonly<Record<CodexModelSeries, string>> = {
  astra: "gpt-6.3-astra",
  sol: "gpt-6.2-sol",
  terra: "gpt-6.1-terra",
  luna: "gpt-6-luna",
};
export const freshRecords = (ageMs = 0): RecordTable => ({
  astra: recordOf(LATEST.astra, ageMs),
  sol: recordOf(LATEST.sol, ageMs),
  terra: recordOf(LATEST.terra, ageMs),
  luna: recordOf(LATEST.luna, ageMs),
});
export const resolved = (overrides: Partial<Record<CodexModelSeries, string>> = {}) =>
  Object.entries({ ...LATEST, ...overrides }).map(
    ([series, model]): CodexModelResolution => ({
      ok: true,
      series: series as CodexModelSeries,
      model,
      source: "refreshed",
      resolvedAt: NOW.toISOString(),
    }),
  );

/** GUI に同梱の engine 0.179.0 が渡す形 (L6 §2.2)。値は作り直したもの。 */
export const spawnInput = (model?: string, effort?: string) => ({
  session_id: "00000000-0000-7000-8000-000000000001",
  hook_event_name: "PreToolUse",
  model: "gpt-6.3-astra",
  tool_name: "collaborationspawn_agent",
  tool_input: {
    task_name: "fixture",
    fork_turns: "none",
    message: "gAAAAABfixture-encrypted",
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { reasoning_effort: effort }),
  },
});

export const check = (model: string | undefined, ports: GuiCodexModelPorts) =>
  checkCodexSpawn(model === undefined ? {} : { model }, () => ports);

export const temporary: string[] = [];
export const temporaryDirectory = (): string => {
  const path = mkdtempSync(join(tmpdir(), "codex-lane-"));
  temporary.push(path);
  return path;
};
afterAll(() => {
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
});

export const sessionMeta = (payload: Record<string, unknown>): string =>
  `${JSON.stringify({ type: "session_meta", payload })}\n`;
export const GUI_ROOT = { originator: "codex_vscode", source: "vscode", thread_source: "user" };
export const turnContext = (effort: string): string =>
  `${JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.3-astra", effort } })}\n`;
