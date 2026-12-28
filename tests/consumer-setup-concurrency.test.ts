/**
 * 並んだ setup、初回導入の hook の移行、`.gitignore` の管理範囲。
 * 契約: dev/docs/design/harness/L6-function-design/consumer-runtime-update.md §4.1、setup-solo-team.md の再生成規則。
 */
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { expect, it, vi } from "vitest";
import { checkSetupSmoke } from "../src/doctor/setup-smoke.ts";
import { hookTimeoutSeconds } from "../src/lint/project-hook.ts";
import type { SetupConsumerRuntimeInput } from "../src/setup/consumer-runtime-contracts.ts";
import { nodeSetupDeps } from "../src/setup/index.ts";
import { canary7SettingsRaw } from "./support/canary7-claude-settings.ts";
import { canary7CodexHooksRaw } from "./support/canary7-codex-hooks.ts";
import {
  copyRuntimeUpdateInstallerCase,
  removeRuntimeUpdateFixtureTree,
  runtimeUpdateActivePointer,
} from "./support/consumer-runtime-update-fixture.ts";
import { runtimePointerIo } from "./support/consumer-runtime-update-fs-spy.ts";
import { createSetupRefreshHarness } from "./support/consumer-setup-refresh-harness.ts";
import { describe, heavyAfterAll, heavyBeforeAll } from "./support/hook-bounds.ts";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const { createRuntimeUpdateFsSpy } = await import("./support/consumer-runtime-update-fs-spy.ts");
  return createRuntimeUpdateFsSpy(actual);
});

const afterCapture = vi.hoisted(() => ({ run: undefined as (() => void) | undefined }));
const installFault = vi.hoisted(() => ({ barrier: "" }));

vi.mock("../src/setup/consumer-runtime-install.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/setup/consumer-runtime-install.ts")>();
  return {
    ...actual,
    createSetupConsumerRuntimeInput(
      input: Parameters<typeof actual.createSetupConsumerRuntimeInput>[0],
    ): SetupConsumerRuntimeInput {
      return {
        ...actual.createSetupConsumerRuntimeInput(input),
        fault: (barrier) => {
          if (barrier === installFault.barrier) throw new Error(`injected ${barrier}`);
        },
      };
    },
  };
});

vi.mock("../src/setup/runtime-tree-snapshot.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/setup/runtime-tree-snapshot.ts")>();
  return {
    ...actual,
    captureRuntimeTree(root: string) {
      const snapshot = actual.captureRuntimeTree(root);
      const run = afterCapture.run;
      afterCapture.run = undefined;
      run?.();
      return snapshot;
    },
  };
});

const block = (body: string) => `# UT-TDD:skill-assets:start\n${body}\n# UT-TDD:skill-assets:end\n`;
/** canary.14〜16 が書いた管理範囲。 */
const oldIgnore = `node_modules/\n\n${block(".ut-tdd/assets/")}`;
const newIgnore = `node_modules/\n\n${block(".ut-tdd/*\n!.ut-tdd/overrides/\n!.ut-tdd/memory/")}`;

/** 記録 hook の timeout を、command の種類ごとに読む。 */
function recordingTimeouts(path: string): Record<string, number> {
  const { hooks } = JSON.parse(readFileSync(path, "utf8")) as {
    hooks: Record<string, { hooks: { command: string; args?: string[]; timeout: number }[] }[]>;
  };
  const found: Record<string, number> = {};
  for (const hook of Object.values(hooks).flatMap((entries) => entries.flatMap((e) => e.hooks))) {
    const line = [hook.command, ...(hook.args ?? [])].join(" ");
    const name = /(session start|hook post-tool-use|session summary)$/.exec(line)?.[1];
    if (name) found[name] = hook.timeout;
  }
  return found;
}

function placeCanary7Hooks(consumerRoot: string): void {
  for (const [path, text] of [
    [".claude/settings.json", canary7SettingsRaw],
    [".codex/hooks.json", canary7CodexHooksRaw],
  ] as const) {
    mkdirSync(join(consumerRoot, path, ".."), { recursive: true });
    writeFileSync(join(consumerRoot, path), text);
  }
}

describe("consumer setup: concurrency, first-run hook migration and ignore range", () => {
  let harness: Awaited<ReturnType<typeof createSetupRefreshHarness>>;
  heavyBeforeAll("pack", async () => {
    harness = await createSetupRefreshHarness();
  });
  heavyAfterAll("teardown", () => harness?.remove());

  async function withConsumer(
    check: (input: { root: string; consumerRoot: string; releaseDir: string }) => Promise<void>,
  ): Promise<void> {
    const testCase = copyRuntimeUpdateInstallerCase(harness.fixture);
    try {
      await check(testCase);
    } finally {
      removeRuntimeUpdateFixtureTree(testCase.root);
    }
  }

  /** 後の setup が写しを取った直後に、先に完了した setup の tree を同じ path へ置く。 */
  function finishOtherSetupAfterCapture(finished: string, consumerRoot: string): void {
    // .git は同じ内容で read-only なので写さない。
    afterCapture.run = () =>
      cpSync(finished, consumerRoot, {
        recursive: true,
        filter: (source) => basename(source) !== ".git",
      });
  }

  it.each([
    ["", "consumer_runtime_identity_mismatch"],
    ["verifySealedAggregate", "consumer_runtime_identity_mismatch"],
    ["releaseConsumerLock", "consumer_runtime_indeterminate"],
  ])("CANDIDATE-U-RTRECOV-009: a setup that wrote nothing keeps the files of the one that finished (fault: %s)", async (barrier, reason) => {
    await withConsumer(async (testCase) => {
      const { root, consumerRoot } = testCase;
      const pristine = join(root, "pristine");
      const finished = join(root, "finished");
      cpSync(consumerRoot, pristine, { recursive: true });
      await harness.install(harness.fixture, testCase);
      renameSync(consumerRoot, finished);
      renameSync(pristine, consumerRoot);
      finishOtherSetupAfterCapture(finished, consumerRoot);

      installFault.barrier = barrier;
      try {
        await expect(harness.install(harness.fixture, testCase)).rejects.toThrow(reason);
      } finally {
        installFault.barrier = "";
      }
      expect(afterCapture.run).toBeUndefined();
      for (const path of [
        ".ut-tdd/runtime/activation/active.json",
        ".ut-tdd/bin/ut-tdd.mjs",
        "AGENTS.md",
      ])
        expect(existsSync(join(consumerRoot, path)), path).toBe(true);
    });
  });

  it("CANDIDATE-U-RTRECOV-011: a late setup keeps the bundle an update retained", async () => {
    await harness.run({
      afterUpdate: async ({ consumerRoot, priorPointer, nextPointer }) => {
        const finished = join(consumerRoot, "..", "finished");
        renameSync(consumerRoot, finished);
        cpSync(harness.fixture.consumerRoot, consumerRoot, { recursive: true });
        finishOtherSetupAfterCapture(finished, consumerRoot);

        await expect(harness.install(harness.fixture, { consumerRoot })).rejects.toThrow(
          "consumer_runtime_identity_mismatch",
        );
        expect(afterCapture.run).toBeUndefined();
        expect(readFileSync(nextPointer.path)).toEqual(nextPointer.bytes);
        // 旧 bundle の bytes は、この後の harness の検査が版上げの前と比べる。
        expect(existsSync(priorPointer.bundlePath)).toBe(true);
      },
    });
  });

  it("CANDIDATE-U-RTRECOV-010: the first install migrates committed canary.7 hooks", async () => {
    await withConsumer(async (testCase) => {
      const { consumerRoot } = testCase;
      placeCanary7Hooks(consumerRoot);

      const result = await harness.install(harness.fixture, testCase);

      const post = hookTimeoutSeconds("post-tool-use");
      const summary = hookTimeoutSeconds("session-summary");
      expect(recordingTimeouts(join(consumerRoot, ".claude/settings.json"))).toEqual({
        "session start": 30,
        "hook post-tool-use": post,
        "session summary": summary,
      });
      expect(recordingTimeouts(join(consumerRoot, ".codex/hooks.json"))).toEqual({
        "session start": hookTimeoutSeconds("session-start"),
        "hook post-tool-use": post,
        "session summary": summary,
      });
      const written = result.status === "installed" ? result.setup.written : [];
      expect(
        written
          .map((path) => path.replaceAll("\\", "/"))
          .filter((path) => path === ".claude/settings.json" || path === ".codex/hooks.json"),
      ).toEqual([".claude/settings.json", ".codex/hooks.json"]);
      expect(checkSetupSmoke(nodeSetupDeps(consumerRoot)).messages).toEqual([
        expect.stringContaining("setup-smoke - OK"),
      ]);
    });
  });

  it("CANDIDATE-U-RTRECOV-012: a failed hook migration on the first install completes on rerun", async () => {
    await withConsumer(async (testCase) => {
      const { consumerRoot } = testCase;
      placeCanary7Hooks(consumerRoot);
      const settings = join(realpathSync.native(consumerRoot), ".claude", "settings.json");
      Object.assign(runtimePointerIo, {
        enabled: true,
        settingsPath: settings,
        failSettingsRenameWithEperm: true,
        settingsRenameEpermRaised: false,
      });
      try {
        await expect(harness.install(harness.fixture, testCase)).rejects.toThrow(
          "consumer_runtime_indeterminate:settings_migration",
        );
        expect(runtimePointerIo.settingsRenameEpermRaised).toBe(true);
      } finally {
        Object.assign(runtimePointerIo, {
          enabled: false,
          settingsPath: "",
          failSettingsRenameWithEperm: false,
          settingsRenameEpermRaised: false,
        });
      }
      expect(readFileSync(settings, "utf8")).toBe(canary7SettingsRaw);
      const pointer = runtimeUpdateActivePointer(consumerRoot).bytes;

      expect(await harness.install(harness.fixture, testCase)).toMatchObject({
        status: "already-installed",
      });
      expect(runtimeUpdateActivePointer(consumerRoot).bytes).toEqual(pointer);
      expect(checkSetupSmoke(nodeSetupDeps(consumerRoot)).messages).toEqual([
        expect.stringContaining("setup-smoke - OK"),
      ]);
    });
  });

  it("CANDIDATE-U-CICONS-020: the ignore range keeps overrides and memory visible to git", async () => {
    await withConsumer(async (testCase) => {
      const { consumerRoot } = testCase;
      const ignorePath = join(consumerRoot, ".gitignore");
      writeFileSync(ignorePath, oldIgnore);
      await harness.install(harness.fixture, testCase);
      expect(readFileSync(ignorePath, "utf8")).toBe(newIgnore);

      for (const path of ["overrides/o.json", "memory/a.md", "state/s.json", "cache/c.txt"]) {
        mkdirSync(join(consumerRoot, ".ut-tdd", path, ".."), { recursive: true });
        writeFileSync(join(consumerRoot, ".ut-tdd", path), "{}\n");
      }
      const visible = execFileSync("git", ["status", "--porcelain", "-uall", "--", ".ut-tdd"], {
        cwd: consumerRoot,
        encoding: "utf8",
      });
      expect(visible.trim().split("\n").sort()).toEqual([
        "?? .ut-tdd/memory/a.md",
        "?? .ut-tdd/overrides/o.json",
      ]);

      // 版上げと同版再実行は、同じ書き手で旧形の範囲を置き換える。
      writeFileSync(ignorePath, oldIgnore);
      await harness.install(harness.fixture, testCase);
      expect(readFileSync(ignorePath, "utf8")).toBe(newIgnore);
    });
  });
});
