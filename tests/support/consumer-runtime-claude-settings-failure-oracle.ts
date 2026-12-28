import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { guardBootstrapHookArgs } from "../../src/lint/project-hook.ts";
import * as setupApi from "../../src/setup/index.ts";
import { canary7SettingsRaw } from "./canary7-claude-settings.ts";
import {
  type RuntimeFixture,
  runtimeUpdateActivePointer,
} from "./consumer-runtime-update-fixture.ts";
import { runtimePointerIo } from "./consumer-runtime-update-fs-spy.ts";
import type { runConsumerRuntimeUpdateRetentionOracle } from "./consumer-runtime-update-red-helper.ts";
import { readFileWithBigStat } from "./fs-handle.ts";

type InstallRuntime = Parameters<
  typeof runConsumerRuntimeUpdateRetentionOracle
>[0]["installRuntime"];
type RuntimeUpdateOracle = (
  options?: Partial<Parameters<typeof runConsumerRuntimeUpdateRetentionOracle>[0]>,
) => Promise<void>;

type FailureState = {
  readonly error: unknown;
  readonly settings: Buffer;
  readonly mode: bigint;
  readonly pointer: Buffer;
  readonly bundle: string;
  readonly tempPath: string;
  readonly tempPresentOnRename: boolean;
  readonly tempPresentAfterFailure: boolean;
  readonly directWrites: string[];
  readonly compiledDigest: string;
  readonly artifactDigest: string;
};

type RetryState = {
  readonly result: { readonly status: "installed" | "already-installed" };
  readonly pointer: Buffer;
  readonly history: Buffer;
  readonly settings: string;
};

type ReplayFailureState = {
  readonly error: unknown;
  readonly settings: Buffer;
  readonly mode: bigint;
  readonly pointer: Buffer;
  readonly tempPath: string;
  readonly tempPresentOnRename: boolean;
  readonly tempPresentAfterFailure: boolean;
  readonly renameAttempts: number;
  readonly epermRaised: boolean;
  readonly directWrites: string[];
};

const claudeSettingsFile = (root: string) =>
  join(realpathSync.native(root), ".claude", "settings.json");
const guardIds = ["agent-guard", "work-guard"] as const;

function install(fixture: RuntimeFixture, consumerRoot: string) {
  return setupApi.installConsumerRuntimeRelease({
    releaseDirectory: fixture.releaseDir,
    expectedConsumerDigest: fixture.anchor,
    consumerRoot,
    tag: fixture.tag,
    executingModulePath: join(
      fixture.releaseDir,
      setupApi.releaseArtifactFileNames(fixture.tag).compiledEsm,
    ),
    runtimeOnly: true,
  });
}

export function registerConsumerRuntimeClaudeSettingsFailureOracle(input: {
  readonly runOracle: RuntimeUpdateOracle;
  readonly installRuntime: InstallRuntime;
}): void {
  it("U-RTUPD-014: settings rename failure leaves runtime B indeterminate and retryable", async () => {
    let updateStarted = false;
    let settingsBefore: Buffer = Buffer.alloc(0);
    let settingsModeBefore = 0n;
    let failureState: FailureState | undefined;
    let replayFailureState: ReplayFailureState | undefined;
    let retryState: RetryState | undefined;

    const installWithRetry: InstallRuntime = async (fixture, options) => {
      if (!updateStarted) return input.installRuntime(fixture, options);

      let failure: unknown;
      try {
        return await install(fixture, options.consumerRoot);
      } catch (error) {
        failure = error;
      }

      const settingsPath = claudeSettingsFile(options.consumerRoot);
      const pointerAfterFailure = runtimeUpdateActivePointer(options.consumerRoot);
      const failedRename = runtimePointerIo.settingsRenameCalls.find(
        (call) => call.destination === settingsPath.replaceAll("\\", "/"),
      );
      const tempPath = failedRename?.source ?? "";
      const failureSettings = readFileWithBigStat(settingsPath);
      failureState = {
        error: failure,
        settings: failureSettings.bytes,
        mode: failureSettings.stat.mode,
        pointer: pointerAfterFailure.bytes,
        bundle: pointerAfterFailure.bundlePath,
        tempPath,
        tempPresentOnRename: failedRename?.sourceExists ?? false,
        tempPresentAfterFailure: tempPath !== "" && existsSync(tempPath),
        directWrites: [...runtimePointerIo.settingsDirectWrites],
        compiledDigest: fixture.runtime.generation.compiled_esm_digest,
        artifactDigest: fixture.runtime.generation.artifact_digest,
      };

      if (!String(failure).includes("consumer_runtime_indeterminate")) throw failure;

      const historyPath = join(pointerAfterFailure.bundlePath, "history.jsonl");
      runtimePointerIo.settingsRenameCalls = [];
      runtimePointerIo.settingsRenameEpermRaised = false;
      runtimePointerIo.failSettingsRenameWithEperm = true;
      let replayError: unknown;
      try {
        await install(fixture, options.consumerRoot);
      } catch (error) {
        replayError = error;
      }
      const replayRename = runtimePointerIo.settingsRenameCalls.find(
        (call) => call.destination === settingsPath.replaceAll("\\", "/"),
      );
      const replayTempPath = replayRename?.source ?? "";
      const settingsFile = readFileWithBigStat(settingsPath);
      replayFailureState = {
        error: replayError,
        settings: settingsFile.bytes,
        mode: settingsFile.stat.mode,
        pointer: runtimeUpdateActivePointer(options.consumerRoot).bytes,
        tempPath: replayTempPath,
        tempPresentOnRename: replayRename?.sourceExists ?? false,
        tempPresentAfterFailure: replayTempPath !== "" && existsSync(replayTempPath),
        renameAttempts: runtimePointerIo.settingsRenameCalls.length,
        epermRaised: runtimePointerIo.settingsRenameEpermRaised,
        directWrites: [...runtimePointerIo.settingsDirectWrites],
      };

      runtimePointerIo.failSettingsRenameWithEperm = false;
      const historyBeforeRetry = readFileSync(historyPath);
      const result = await install(fixture, options.consumerRoot);
      retryState = {
        result,
        pointer: runtimeUpdateActivePointer(options.consumerRoot).bytes,
        history: readFileSync(historyPath),
        settings: readFileWithBigStat(settingsPath).bytes.toString("utf8"),
      };
      expect(retryState.history).toEqual(historyBeforeRetry);
      throw failure;
    };

    try {
      await input.runOracle({
        installRuntime: installWithRetry,
        beforeUpdate: ({ consumerRoot, priorPointer }) => {
          const settingsPath = claudeSettingsFile(consumerRoot);
          mkdirSync(dirname(settingsPath), { recursive: true });
          writeFileSync(settingsPath, canary7SettingsRaw, { mode: 0o640 });
          const before = readFileWithBigStat(settingsPath);
          settingsBefore = before.bytes;
          settingsModeBefore = before.stat.mode;
          runtimePointerIo.enabled = true;
          runtimePointerIo.activePointerPath = priorPointer.path;
          runtimePointerIo.settingsPath = settingsPath;
          runtimePointerIo.failRenameWithEperm = false;
          runtimePointerIo.renameEpermRaised = false;
          runtimePointerIo.pointerRenameCompleted = false;
          runtimePointerIo.failSettingsRenameWithEperm = true;
          runtimePointerIo.settingsRenameEpermRaised = false;
          runtimePointerIo.renameCalls = [];
          runtimePointerIo.settingsRenameCalls = [];
          runtimePointerIo.settingsDirectWrites = [];
          runtimePointerIo.directWrites = [];
          updateStarted = true;
        },
        expectUpdateError: (error, { consumerRoot, priorPointer }) => {
          expect(String(error)).toContain("consumer_runtime_indeterminate");
          expect(runtimePointerIo.renameCalls).toHaveLength(1);
          expect(runtimePointerIo.pointerRenameCompleted).toBe(true);
          expect(runtimePointerIo.settingsRenameEpermRaised).toBe(true);
          // The failed replay, then the retry: guards and recording hooks are two writes (#2266).
          expect(runtimePointerIo.settingsRenameCalls).toHaveLength(3);
          expect(runtimePointerIo.directWrites).toEqual([]);
          expect(failureState).toBeDefined();
          expect(failureState?.error).toBe(error);
          expect(failureState?.settings).toEqual(settingsBefore);
          expect(failureState?.mode).toBe(settingsModeBefore);
          expect(failureState?.pointer).not.toEqual(priorPointer.bytes);
          expect(failureState?.directWrites).toEqual([]);
          expect(failureState?.tempPath).not.toBe("");
          expect(failureState?.tempPresentOnRename).toBe(true);
          expect(failureState?.tempPresentAfterFailure).toBe(false);

          expect(String(replayFailureState?.error)).toContain("consumer_runtime_indeterminate");
          expect(replayFailureState?.settings).toEqual(settingsBefore);
          expect(replayFailureState?.mode).toBe(settingsModeBefore);
          expect(replayFailureState?.pointer).toEqual(failureState?.pointer);
          expect(replayFailureState?.tempPath).not.toBe("");
          expect(replayFailureState?.tempPresentOnRename).toBe(true);
          expect(replayFailureState?.tempPresentAfterFailure).toBe(false);
          expect(replayFailureState?.renameAttempts).toBe(1);
          expect(replayFailureState?.epermRaised).toBe(true);
          expect(replayFailureState?.directWrites).toEqual([]);
          expect(existsSync(replayFailureState?.tempPath ?? "")).toBe(false);

          const current = runtimeUpdateActivePointer(consumerRoot);
          expect(current.bytes).toEqual(failureState?.pointer);
          expect(current.bundlePath).toBe(failureState?.bundle);
          const manifest = JSON.parse(
            readFileSync(join(current.bundlePath, "bundle-manifest.json"), "utf8"),
          ) as { identity: { compiled_esm_digest: string; artifact_set_digest: string } };
          expect(manifest.identity.compiled_esm_digest).toBe(failureState?.compiledDigest);
          expect(manifest.identity.artifact_set_digest).toBe(failureState?.artifactDigest);

          expect(retryState?.result).toMatchObject({ status: "already-installed" });
          expect(retryState?.pointer).toEqual(failureState?.pointer);
          expect(retryState?.history).toBeDefined();
          const migrated = JSON.parse(retryState?.settings ?? "{}") as {
            hooks: {
              PreToolUse: Array<{
                hooks: Array<{ args: string[]; onFailure?: string; blockOnFailure?: unknown }>;
              }>;
            };
          };
          for (const [index, guardId] of guardIds.entries()) {
            const hook = migrated.hooks.PreToolUse[index]?.hooks[0];
            expect(hook?.args).toEqual(guardBootstrapHookArgs(guardId));
            expect(hook?.onFailure).toBe("block");
            expect(hook).not.toHaveProperty("blockOnFailure");
          }
          expect(runtimePointerIo.settingsDirectWrites).toEqual([]);
        },
      });
    } finally {
      runtimePointerIo.enabled = false;
      runtimePointerIo.failSettingsRenameWithEperm = false;
      runtimePointerIo.failRenameWithEperm = false;
      runtimePointerIo.settingsPath = "";
      runtimePointerIo.activePointerPath = "";
      runtimePointerIo.settingsRenameEpermRaised = false;
      runtimePointerIo.pointerRenameCompleted = false;
    }
  });
}
