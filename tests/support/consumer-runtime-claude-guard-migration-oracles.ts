import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { guardBootstrapHookArgs, hookTimeoutSeconds } from "../../src/lint/project-hook.ts";
import * as setupApi from "../../src/setup/index.ts";
import { canary7SettingsRaw } from "./canary7-claude-settings.ts";
import { registerConsumerRuntimeClaudeSettingsFailureOracle } from "./consumer-runtime-claude-settings-failure-oracle.ts";
import {
  runtimeUpdateActivePointer,
  snapshotRuntimeUpdateTree,
} from "./consumer-runtime-update-fixture.ts";
import { runtimePointerIo } from "./consumer-runtime-update-fs-spy.ts";
import type { runConsumerRuntimeUpdateRetentionOracle } from "./consumer-runtime-update-red-helper.ts";
import { readFileWithBigStat } from "./fs-handle.ts";

type RuntimeUpdateOracle = (
  options?: Partial<Parameters<typeof runConsumerRuntimeUpdateRetentionOracle>[0]>,
) => Promise<void>;

const SETTINGS_RELATIVE_PATH = join(".claude", "settings.json");
const STOCK_GUARDS = [
  { matcher: "Agent|Task", id: "agent-guard" },
  { matcher: "Edit|Write|MultiEdit", id: "work-guard" },
] as const;

interface ClaudeSettings {
  hooks: {
    PreToolUse: Array<{
      matcher: string;
      hooks: Array<Record<string, unknown> & { args: string[] }>;
    }>;
    [event: string]: unknown;
  };
  [key: string]: unknown;
}

function settingsPath(root: string): string {
  return join(root, SETTINGS_RELATIVE_PATH);
}

function parseSettings(raw: string): ClaudeSettings {
  return JSON.parse(raw) as ClaudeSettings;
}

function jsonValueEnd(text: string, start: number): number {
  const first = text[start];
  if (first === '"') {
    for (let index = start + 1; index < text.length; index += 1) {
      if (text[index] === "\\") index += 1;
      else if (text[index] === '"') return index + 1;
    }
  } else if (first === "{" || first === "[") {
    const stack = [first === "{" ? "}" : "]"];
    let quoted = false;
    for (let index = start + 1; index < text.length; index += 1) {
      const char = text[index];
      if (quoted) {
        if (char === "\\") index += 1;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if (char === "{") stack.push("}");
      else if (char === "[") stack.push("]");
      else if (char === stack.at(-1)) {
        stack.pop();
        if (stack.length === 0) return index + 1;
      }
    }
  } else {
    let index = start;
    while (index < text.length && ![",", "]", "}"].includes(text[index] ?? "")) index += 1;
    return index;
  }
  throw new Error("canary7-settings-json-value-incomplete");
}

function preToolUseRanges(
  raw: string,
  event = "PreToolUse",
): Array<{
  start: number;
  end: number;
  value: ClaudeSettings["hooks"]["PreToolUse"][number];
}> {
  const key = `"${event}"`;
  const keyIndex = raw.indexOf(key);
  const arrayStart = raw.indexOf("[", keyIndex + key.length);
  if (keyIndex < 0 || arrayStart < 0) throw new Error("canary7-pretooluse-array-missing");
  const ranges: Array<{
    start: number;
    end: number;
    value: ClaudeSettings["hooks"]["PreToolUse"][number];
  }> = [];
  let cursor = arrayStart + 1;
  while (cursor < raw.length) {
    while (/\s/u.test(raw[cursor] ?? "")) cursor += 1;
    if (raw[cursor] === "]") return ranges;
    if (raw[cursor] === ",") {
      cursor += 1;
      continue;
    }
    const start = cursor;
    const end = jsonValueEnd(raw, start);
    ranges.push({
      start,
      end,
      value: JSON.parse(raw.slice(start, end)) as ClaudeSettings["hooks"]["PreToolUse"][number],
    });
    cursor = end;
  }
  throw new Error("canary7-pretooluse-array-incomplete");
}

function preToolUseArrayEnd(raw: string): number {
  const key = '"PreToolUse"';
  const keyIndex = raw.indexOf(key);
  const arrayStart = raw.indexOf("[", keyIndex + key.length);
  if (keyIndex < 0 || arrayStart < 0) throw new Error("canary7-pretooluse-array-missing");
  let depth = 0;
  let quoted = false;
  for (let index = arrayStart; index < raw.length; index += 1) {
    const char = raw[index];
    if (quoted) {
      if (char === "\\") index += 1;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "[") depth += 1;
    else if (char === "]") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  throw new Error("canary7-pretooluse-array-end-missing");
}

function appendCustomizedGuard(raw: string): string {
  const ranges = preToolUseRanges(raw);
  const stockWorkGuard = ranges.find(({ value }) => value.matcher === "Edit|Write|MultiEdit");
  if (!stockWorkGuard) throw new Error("canary7-stock-work-guard-missing");
  const customRaw = raw
    .slice(stockWorkGuard.start, stockWorkGuard.end)
    .replace(/("timeout"\s*:\s*)5/u, "$1 13");
  if (customRaw === raw.slice(stockWorkGuard.start, stockWorkGuard.end))
    throw new Error("canary7-stock-work-guard-timeout-missing");
  const arrayEnd = preToolUseArrayEnd(raw);
  const before = raw.slice(0, arrayEnd).trimEnd();
  return `${before},\n      ${customRaw.trimStart()}\n${raw.slice(arrayEnd)}`;
}

function maskStockGuardBytes(raw: string, timeoutFor: (id: string) => number): string {
  const candidates = preToolUseRanges(raw).filter(({ value }) =>
    STOCK_GUARDS.some(
      ({ matcher, id }) => value.matcher === matcher && value.hooks[0]?.timeout === timeoutFor(id),
    ),
  );
  if (candidates.length !== STOCK_GUARDS.length)
    throw new Error("stock-guard-entry-count-mismatch");
  let masked = raw;
  for (const [index, range] of [...candidates.entries()].reverse()) {
    masked = `${masked.slice(0, range.start)}<stock-guard-${index}>${masked.slice(range.end)}`;
  }
  return masked;
}

// The canary.7 recording hooks move in the same upgrade (CANDIDATE-U-RECHOOKMIG-011 fixes their
// result), so U-RTUPD-012/013 leave their two matcher objects out of the byte comparison.
function maskRecordingHookBytes(raw: string): string {
  let masked = raw;
  for (const [event, statusMessage] of [
    ["PostToolUse", "session-log: post tool use (fail-open)"],
    ["Stop", "session-log: PLAN digest summary (fail-open)"],
  ] as const) {
    const range = preToolUseRanges(masked, event).find(
      ({ value }) => value.hooks[0]?.statusMessage === statusMessage,
    );
    if (!range) throw new Error(`recording-hook-${event}-missing`);
    masked = `${masked.slice(0, range.start)}"<recording-hook>"${masked.slice(range.end)}`;
  }
  return masked;
}

function assertMigratedSettings(beforeRaw: string, afterRaw: string): void {
  expect(
    maskStockGuardBytes(maskRecordingHookBytes(afterRaw), (id) =>
      hookTimeoutSeconds(id as "agent-guard" | "work-guard"),
    ),
  ).toBe(maskStockGuardBytes(maskRecordingHookBytes(beforeRaw), () => 5));
  const before = parseSettings(beforeRaw);
  const after = parseSettings(afterRaw);
  for (const { matcher, id } of STOCK_GUARDS) {
    const oldEntry = preToolUseRanges(beforeRaw).find(
      ({ value }) => value.matcher === matcher,
    )?.value;
    const currentEntry = after.hooks.PreToolUse.find((entry) => entry.matcher === matcher);
    const oldHook = oldEntry?.hooks[0];
    const currentHook = currentEntry?.hooks[0];
    if (!oldHook || !currentHook) throw new Error(`stock-guard-${id}-missing`);
    const expectedHook = { ...oldHook };
    delete expectedHook.blockOnFailure;
    expect(currentHook).toEqual({
      ...expectedHook,
      timeout: hookTimeoutSeconds(id),
      args: [...guardBootstrapHookArgs(id)],
      onFailure: "block",
    });
  }
  expect(after.hooks.PreToolUse).toHaveLength(before.hooks.PreToolUse.length);
}

function installOptions(
  consumerRoot: string,
  releaseFixture: { releaseDir: string; anchor: string; tag: string },
  includeSetupDeps = false,
) {
  return {
    releaseDirectory: releaseFixture.releaseDir,
    expectedConsumerDigest: releaseFixture.anchor,
    consumerRoot,
    tag: releaseFixture.tag,
    executingModulePath: join(
      releaseFixture.releaseDir,
      setupApi.releaseArtifactFileNames(releaseFixture.tag).compiledEsm,
    ),
    ...(includeSetupDeps
      ? {
          setupDeps: () => ({
            ...setupApi.nodeSetupDeps(consumerRoot),
            initializeHarnessDb: undefined,
          }),
        }
      : {}),
  };
}

export async function runClaudeGuardUpgradeMigrationOracle(
  runOracle: RuntimeUpdateOracle,
): Promise<{ launcherBefore: Buffer; launcherAfter: Buffer }> {
  const originalRaw = appendCustomizedGuard(canary7SettingsRaw);
  let launcherBefore: Buffer | undefined;
  let launcherAfter: Buffer | undefined;
  await runOracle({
    assertIdempotentReplay: true,
    snapshotTree: (root) => [
      ...snapshotRuntimeUpdateTree(root),
      String(statSync(settingsPath(root), { bigint: true }).mtimeNs),
    ],
    beforeUpdate: ({ consumerRoot }) => {
      mkdirSync(dirname(settingsPath(consumerRoot)), { recursive: true });
      writeFileSync(settingsPath(consumerRoot), originalRaw);
      launcherBefore = readFileSync(join(consumerRoot, ".ut-tdd", "bin", "ut-tdd.mjs"));
    },
    afterUpdate: ({ consumerRoot }) => {
      const currentRaw = readFileSync(settingsPath(consumerRoot), "utf8");
      assertMigratedSettings(originalRaw, currentRaw);
      launcherAfter = readFileSync(join(consumerRoot, ".ut-tdd", "bin", "ut-tdd.mjs"));
      const runtimeAbsentRoot = join(consumerRoot, "missing-runtime");
      mkdirSync(runtimeAbsentRoot);
      const current = parseSettings(currentRaw);
      for (const { matcher } of STOCK_GUARDS) {
        const hook = current.hooks.PreToolUse.find((entry) => entry.matcher === matcher)?.hooks[0];
        if (!hook) throw new Error(`migrated-hook-${matcher}-missing`);
        const result = spawnSync(process.execPath, hook.args, {
          cwd: runtimeAbsentRoot,
          env: { ...process.env, CLAUDE_PROJECT_DIR: runtimeAbsentRoot },
          encoding: "utf8",
        });
        expect(result.status, result.stderr).toBe(2);
        expect(result.stderr).toContain("consumer_runtime_absent");
      }
    },
  });
  if (!launcherBefore || !launcherAfter) throw new Error("upgrade-launcher-evidence-missing");
  return { launcherBefore, launcherAfter };
}

export async function runClaudeGuardSameVersionRecoveryOracle(
  runOracle: RuntimeUpdateOracle,
): Promise<string[]> {
  const noOpStatuses: string[] = [];
  await runOracle({
    afterUpdate: async ({ consumerRoot, nextFixture, nextPointer }) => {
      const path = settingsPath(consumerRoot);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, canary7SettingsRaw);
      const historyPath = join(nextPointer.bundlePath, "history.jsonl");
      const beforeHistory = readFileSync(historyPath);
      const priorSpyState = {
        enabled: runtimePointerIo.enabled,
        settingsPath: runtimePointerIo.settingsPath,
        settingsDirectWrites: runtimePointerIo.settingsDirectWrites,
        settingsRenameCalls: runtimePointerIo.settingsRenameCalls,
        failSettingsRenameWithEperm: runtimePointerIo.failSettingsRenameWithEperm,
        settingsRenameEpermRaised: runtimePointerIo.settingsRenameEpermRaised,
      };
      const replay = await setupApi.installConsumerRuntimeRelease(
        installOptions(consumerRoot, nextFixture, true),
      );
      expect(replay).toMatchObject({ status: "already-installed" });
      const migratedRaw = readFileSync(path, "utf8");
      assertMigratedSettings(canary7SettingsRaw, migratedRaw);
      expect(runtimeUpdateActivePointer(consumerRoot).bytes).toEqual(nextPointer.bytes);
      expect(readFileSync(historyPath)).toEqual(beforeHistory);

      const assertNoOpSettingsReplay = async (expectedRaw: string): Promise<void> => {
        const before = readFileWithBigStat(path);
        const bytesBefore = before.bytes;
        const mtimeBefore = before.stat.mtimeNs;
        const pointerBefore = runtimeUpdateActivePointer(consumerRoot).bytes;
        const historyBeforeReplay = readFileSync(historyPath);

        // Enable after fixture and snapshot reads so only the no-op call is counted.
        runtimePointerIo.enabled = true;
        runtimePointerIo.settingsPath = path;
        runtimePointerIo.settingsDirectWrites = [];
        runtimePointerIo.settingsRenameCalls = [];
        runtimePointerIo.failSettingsRenameWithEperm = false;
        runtimePointerIo.settingsRenameEpermRaised = false;
        try {
          const noOpReplay = await setupApi.installConsumerRuntimeRelease(
            installOptions(consumerRoot, nextFixture, true),
          );
          expect(noOpReplay).toMatchObject({ status: "already-installed" });
          noOpStatuses.push(noOpReplay.status);
          expect(runtimePointerIo.settingsDirectWrites).toEqual([]);
          expect(runtimePointerIo.settingsRenameCalls).toEqual([]);
          const after = readFileWithBigStat(path);
          expect(after.bytes).toEqual(bytesBefore);
          expect(after.bytes.toString("utf8")).toBe(expectedRaw);
          expect(after.stat.mtimeNs).toBe(mtimeBefore);
          expect(runtimeUpdateActivePointer(consumerRoot).bytes).toEqual(pointerBefore);
          expect(readFileSync(historyPath)).toEqual(historyBeforeReplay);
        } finally {
          runtimePointerIo.enabled = priorSpyState.enabled;
          runtimePointerIo.settingsPath = priorSpyState.settingsPath;
          runtimePointerIo.settingsDirectWrites = priorSpyState.settingsDirectWrites;
          runtimePointerIo.settingsRenameCalls = priorSpyState.settingsRenameCalls;
          runtimePointerIo.failSettingsRenameWithEperm = priorSpyState.failSettingsRenameWithEperm;
          runtimePointerIo.settingsRenameEpermRaised = priorSpyState.settingsRenameEpermRaised;
        }
      };

      await assertNoOpSettingsReplay(migratedRaw);

      // harness の hook はあるが移行の対象が無い設定は、利用者が調整したものとして書き換えない。
      const noTargetRaw =
        '{\n  "hooks": {\n    "Stop": [{ "hooks": [{ "type": "command", "command": "node .ut-tdd/bin/ut-tdd.mjs session summary" }] }]\n  }\n}\n';
      writeFileSync(path, noTargetRaw);
      await assertNoOpSettingsReplay(noTargetRaw);

      // harness の hook が 1 つも無い設定には 1 度だけ追記し、その後は書かない (consumer-runtime-update.md §3.3)。
      const ownHook = { hooks: [{ type: "command", command: "npm run lint" }] };
      writeFileSync(path, JSON.stringify({ hooks: { SessionStart: [ownHook] } }));
      expect(
        await setupApi.installConsumerRuntimeRelease(
          installOptions(consumerRoot, nextFixture, true),
        ),
      ).toMatchObject({ status: "already-installed" });
      const appendedRaw = readFileSync(path, "utf8");
      const appended = parseSettings(appendedRaw);
      expect(JSON.parse(appendedRaw).hooks.SessionStart[0]).toEqual(ownHook);
      for (const { matcher } of STOCK_GUARDS)
        expect(appended.hooks.PreToolUse.some((entry) => entry.matcher === matcher)).toBe(true);
      await assertNoOpSettingsReplay(appendedRaw);
    },
  });
  return noOpStatuses;
}

type InstallRuntime = Parameters<
  typeof runConsumerRuntimeUpdateRetentionOracle
>[0]["installRuntime"];

export function registerClaudeGuardMigrationOracles(input: {
  readonly runOracle: RuntimeUpdateOracle;
  readonly installRuntime: InstallRuntime;
}): void {
  it("U-RTUPD-012: upgrade migrates stock Claude guards and preserves custom settings", async () => {
    const evidence = await runClaudeGuardUpgradeMigrationOracle(input.runOracle);
    expect(evidence.launcherAfter).toEqual(evidence.launcherBefore);
  });
  it("U-RTUPD-013: a same-version rerun migrates stock settings without changing runtime", async () => {
    const statuses = await runClaudeGuardSameVersionRecoveryOracle(input.runOracle);
    expect(statuses).toEqual(["already-installed", "already-installed", "already-installed"]);
  });
  registerConsumerRuntimeClaudeSettingsFailureOracle(input);
}
