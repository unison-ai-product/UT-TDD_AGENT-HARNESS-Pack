/**
 * issue #2266: 版上げでの canary.7 の記録 hook の timeout の移行 (`migrateCanary7RecordingHooks`)。
 * 契約: dev/docs/design/harness/L6-function-design/recording-hook-timeout-upgrade-migration.md
 * test-design: dev/docs/test-design/harness/L7-unit/L7-recording-hook-timeout-upgrade-migration-test-design.md の
 * CANDIDATE-U-RECHOOKMIG-001〜013。Codex の移行元は公開した canary.7 の実 bytes
 * (dev/tests/support/canary7-codex-hooks.ts)。011〜013 は update / replay の経路を通す。
 *
 * 比較は bytes で行う。JSON.parse の値の比較は、file 全体の再 serialize で通ってしまうため使わない。
 */
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { guardBootstrapHookArgs, hookTimeoutSeconds } from "../src/lint/project-hook.ts";
import * as setupApi from "../src/setup/index.ts";
import { canary7SettingsRaw } from "./support/canary7-claude-settings.ts";
import { canary7CodexHooksRaw } from "./support/canary7-codex-hooks.ts";
import {
  createRuntimeUpdateFixture,
  type RuntimeFixture,
  removeRuntimeUpdateFixtureTree,
  runtimeUpdateActivePointer,
} from "./support/consumer-runtime-update-fixture.ts";
import { runtimePointerIo } from "./support/consumer-runtime-update-fs-spy.ts";
import { createRuntimeUpdateOracleRunner } from "./support/consumer-runtime-update-red-helper.ts";
import { readFileWithBigStat } from "./support/fs-handle.ts";
import { describe, heavyAfterAll, heavyBeforeAll } from "./support/hook-bounds.ts";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const { createRuntimeUpdateFsSpy } = await import("./support/consumer-runtime-update-fs-spy.ts");
  return createRuntimeUpdateFsSpy(actual);
});

type Migrate = (repoRoot: string) => readonly string[];

const SETTINGS = ".claude/settings.json";
const CODEX = ".codex/hooks.json";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function loadMigrate(): Promise<Migrate> {
  const mod = (await import("../src/setup/consumer-claude-guard-migration.ts")) as {
    migrateCanary7RecordingHooks?: Migrate;
  };
  expect(typeof mod.migrateCanary7RecordingHooks).toBe("function");
  return mod.migrateCanary7RecordingHooks as Migrate;
}

function repo(files: Record<string, string | Buffer>): string {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-recording-timeout-"));
  roots.push(root);
  for (const [rel, body] of Object.entries(files)) {
    const path = join(root, rel);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, body);
  }
  return root;
}

const read = (root: string, rel: string) => readFileSync(join(root, rel));
// 15 MB の ut-tdd.mjs を Buffer のまま toEqual で比べると、等しくても heap を使い切る (#2751)。
const bundleDigests = (bundlePath: string) =>
  ["ut-tdd.mjs", "bundle-manifest.json", "history.jsonl"].map((name) => [
    name,
    createHash("sha256")
      .update(readFileSync(join(bundlePath, name)))
      .digest("hex"),
  ]);

// canary.7 の fixture 内の、記録 hook の matcher object を一意に指す断片。
const POST_TIMEOUT =
  '"args": [".ut-tdd/bin/ut-tdd.mjs","hook","post-tool-use"],\n            "timeout": 5,';
const STOP_TIMEOUT =
  '"args": [".ut-tdd/bin/ut-tdd.mjs","session","summary"],\n            "timeout": 5,';
const POST_STATUS = '"statusMessage": "session-log: post tool use (fail-open)"';
const STOP_STATUS = '"statusMessage": "session-log: PLAN digest summary (fail-open)"';

// 断片がちょうど 1 回出る前提で置換する (0 回や複数回なら fixture の取り違えとして落とす)。
function swap(text: string, from: string, to: string): string {
  const count = text.split(from).length - 1;
  if (count !== 1)
    throw new Error(`expected exactly one occurrence, got ${count}: ${from.slice(0, 40)}`);
  return text.replace(from, to);
}

const postMigrated = (text: string) =>
  swap(
    text,
    POST_TIMEOUT,
    POST_TIMEOUT.replace('"timeout": 5', `"timeout": ${hookTimeoutSeconds("post-tool-use")}`),
  );
const stopMigrated = (text: string) =>
  swap(
    text,
    STOP_TIMEOUT,
    STOP_TIMEOUT.replace('"timeout": 5', `"timeout": ${hookTimeoutSeconds("session-summary")}`),
  );

// Codex の記録 hook 3 本の `timeout: 5` だけを差し替える (guard 2 本は 5 のまま)。
function codexWithTimeout(timeout: number): string {
  let text = canary7CodexHooksRaw;
  for (const command of ["session start", "hook post-tool-use", "session summary"]) {
    const from = `ut-tdd.mjs\\" ${command}",\n            "timeout": 5,`;
    text = swap(text, from, from.replace('"timeout": 5', `"timeout": ${timeout}`));
  }
  return text;
}
// 記録 hook 3 本の予算はどれも 60 (下の fixture のテストで確かめる)。
const codexMigrated = () => codexWithTimeout(hookTimeoutSeconds("post-tool-use"));

it("fixture: canary.7 の記録 hook の断片はそれぞれ一意に 1 回出る (前提の健全性)", () => {
  for (const from of [POST_TIMEOUT, STOP_TIMEOUT, POST_STATUS, STOP_STATUS]) {
    expect(canary7SettingsRaw.split(from).length - 1).toBe(1);
  }
});

it("fixture: 移行先の予算は記録 hook 60 である (本 Red の期待値の前提)", () => {
  expect(hookTimeoutSeconds("post-tool-use")).toBe(60);
  expect(hookTimeoutSeconds("session-summary")).toBe(60);
  expect(hookTimeoutSeconds("session-start")).toBe(60);
});

it("probe: この host で symlink を作れる (CANDIDATE-U-RECHOOKMIG-010d の前提)", () => {
  const root = repo({ "target.json": "{}" });
  symlinkSync(join(root, "target.json"), join(root, "link.json"));
  expect(readFileSync(join(root, "link.json"), "utf8")).toBe("{}");
});

it("CANDIDATE-U-RECHOOKMIG-001: PostToolUse と Stop の session summary だけが bytes で 60 に移る", async () => {
  const migrate = await loadMigrate();
  const root = repo({ [SETTINGS]: canary7SettingsRaw });
  expect(migrate(root)).toEqual([SETTINGS]);
  expect(
    read(root, SETTINGS).equals(Buffer.from(stopMigrated(postMigrated(canary7SettingsRaw)))),
  ).toBe(true);
});

it("CANDIDATE-U-RECHOOKMIG-002: Codex の SessionStart・PostToolUse・Stop だけが bytes で 60 に移る", async () => {
  const migrate = await loadMigrate();
  const root = repo({ [CODEX]: canary7CodexHooksRaw });
  expect(migrate(root)).toEqual([CODEX]);
  expect(read(root, CODEX).toString("utf8")).toBe(codexMigrated());
});

it("CANDIDATE-U-RECHOOKMIG-003: 2 回続けて呼ぶと、1 回目は両 file を移行し、2 回目は空で bytes 不変 (冪等)", async () => {
  const migrate = await loadMigrate();
  const root = repo({ [SETTINGS]: canary7SettingsRaw, [CODEX]: canary7CodexHooksRaw });
  expect(migrate(root)).toEqual([SETTINGS, CODEX]);
  const once = [read(root, SETTINGS), read(root, CODEX)];
  expect(migrate(root)).toEqual([]);
  expect([read(root, SETTINGS), read(root, CODEX)]).toEqual(once);
});

it("CANDIDATE-U-RECHOOKMIG-004: CRLF の file では移行した entry も \\r\\n で、他の bytes は不変", async () => {
  const migrate = await loadMigrate();
  const crlf = canary7SettingsRaw.replace(/\n/g, "\r\n");
  const root = repo({ [SETTINGS]: crlf });
  expect(migrate(root)).toEqual([SETTINGS]);
  const expected = stopMigrated(postMigrated(canary7SettingsRaw)).replace(/\n/g, "\r\n");
  expect(read(root, SETTINGS).equals(Buffer.from(expected))).toBe(true);
});

it("CANDIDATE-U-RECHOOKMIG-005: PostToolUse が 30 (利用者の値) なら動かず、Stop の session summary だけが移る", async () => {
  const migrate = await loadMigrate();
  const raw = swap(
    canary7SettingsRaw,
    POST_TIMEOUT,
    POST_TIMEOUT.replace('"timeout": 5', '"timeout": 30'),
  );
  const root = repo({ [SETTINGS]: raw });
  expect(migrate(root)).toEqual([SETTINGS]);
  expect(read(root, SETTINGS).equals(Buffer.from(stopMigrated(raw)))).toBe(true);
});

it("CANDIDATE-U-RECHOOKMIG-006: Claude の記録 hook が canary.8〜10 の 30 なら、戻り値は空で bytes 不変", async () => {
  const migrate = await loadMigrate();
  const raw = swap(
    swap(canary7SettingsRaw, POST_TIMEOUT, POST_TIMEOUT.replace('"timeout": 5', '"timeout": 30')),
    STOP_TIMEOUT,
    STOP_TIMEOUT.replace('"timeout": 5', '"timeout": 30'),
  );
  const root = repo({ [SETTINGS]: raw });
  expect(migrate(root)).toEqual([]);
  expect(read(root, SETTINGS).equals(Buffer.from(raw))).toBe(true);
});

it("CANDIDATE-U-RECHOOKMIG-006: Codex の記録 hook が canary.8〜10 の 30 なら、戻り値は空で bytes 不変", async () => {
  const migrate = await loadMigrate();
  const raw = codexWithTimeout(30);
  const root = repo({ [CODEX]: raw });
  expect(migrate(root)).toEqual([]);
  expect(read(root, CODEX).toString("utf8")).toBe(raw);
});

it("CANDIDATE-U-RECHOOKMIG-007: 公開していない statusMessage (現行の文言) の Stop は動かず、PostToolUse だけが移る", async () => {
  const migrate = await loadMigrate();
  const raw = swap(
    canary7SettingsRaw,
    STOP_STATUS,
    '"statusMessage": "session-log: work digest summary (fail-open)"',
  );
  const root = repo({ [SETTINGS]: raw });
  expect(migrate(root)).toEqual([SETTINGS]);
  expect(read(root, SETTINGS).equals(Buffer.from(postMigrated(raw)))).toBe(true);
});

it("CANDIDATE-U-RECHOOKMIG-008: 利用者が足したフィールド (async) を持つ PostToolUse は動かず、Stop だけが移る", async () => {
  const migrate = await loadMigrate();
  const raw = swap(canary7SettingsRaw, POST_STATUS, `${POST_STATUS},\n            "async": false`);
  const root = repo({ [SETTINGS]: raw });
  expect(migrate(root)).toEqual([SETTINGS]);
  expect(read(root, SETTINGS).equals(Buffer.from(stopMigrated(raw)))).toBe(true);
});

it("CANDIDATE-U-RECHOOKMIG-009: timeout の key が重複し、後の値が 5 の PostToolUse は bytes 不変 (token 数が違う)", async () => {
  const migrate = await loadMigrate();
  const raw = swap(
    canary7SettingsRaw,
    POST_TIMEOUT,
    POST_TIMEOUT.replace('"timeout": 5', '"timeout": 30,\n            "timeout": 5'),
  );
  const root = repo({ [SETTINGS]: raw });
  expect(migrate(root)).toEqual([SETTINGS]);
  expect(read(root, SETTINGS).equals(Buffer.from(stopMigrated(raw)))).toBe(true);
});

it("CANDIDATE-U-RECHOOKMIG-010a: 不正な JSON は例外にせず、戻り値は Codex だけで bytes 不変", async () => {
  const migrate = await loadMigrate();
  const bad = "{ not json";
  const root = repo({ [SETTINGS]: bad, [CODEX]: canary7CodexHooksRaw });
  expect(migrate(root)).toEqual([CODEX]);
  expect(read(root, SETTINGS).equals(Buffer.from(bad))).toBe(true);
});

it("CANDIDATE-U-RECHOOKMIG-010b: 不正な UTF-8 は例外にせず、戻り値は Codex だけで bytes 不変", async () => {
  const migrate = await loadMigrate();
  const bad = Buffer.from([0x7b, 0xff, 0xfe, 0x7d]);
  const root = repo({ [SETTINGS]: bad, [CODEX]: canary7CodexHooksRaw });
  expect(migrate(root)).toEqual([CODEX]);
  expect(read(root, SETTINGS).equals(bad)).toBe(true);
});

it("CANDIDATE-U-RECHOOKMIG-010c: hooks.PostToolUse と hooks.Stop が無い file は、戻り値は Codex だけで bytes 不変", async () => {
  const migrate = await loadMigrate();
  const raw = `${JSON.stringify({ hooks: { PreToolUse: [] } }, null, 2)}\n`;
  const root = repo({ [SETTINGS]: raw, [CODEX]: canary7CodexHooksRaw });
  expect(migrate(root)).toEqual([CODEX]);
  expect(read(root, SETTINGS).equals(Buffer.from(raw))).toBe(true);
});

it("CANDIDATE-U-RECHOOKMIG-010d: symlink の .claude/settings.json は、戻り値は Codex だけで、先の file も bytes 不変", async () => {
  const migrate = await loadMigrate();
  const root = repo({
    "outside/settings.json": canary7SettingsRaw,
    [CODEX]: canary7CodexHooksRaw,
  });
  mkdirSync(join(root, ".claude"), { recursive: true });
  symlinkSync(join(root, "outside", "settings.json"), join(root, SETTINGS));
  expect(migrate(root)).toEqual([CODEX]);
  expect(read(root, "outside/settings.json").equals(Buffer.from(canary7SettingsRaw))).toBe(true);
});

describe("版上げと同じ Release の再実行の経路", () => {
  let fixture: RuntimeFixture;
  heavyBeforeAll("pack", async () => {
    fixture = await createRuntimeUpdateFixture();
  });
  heavyAfterAll("teardown", () => {
    if (fixture) removeRuntimeUpdateFixtureTree(fixture.root);
  });

  const installRuntime = (
    release: RuntimeFixture,
    options: { readonly consumerRoot: string; readonly fault?: (barrier: string) => void },
  ) =>
    setupApi.installConsumerRuntimeRelease({
      releaseDirectory: release.releaseDir,
      expectedConsumerDigest: release.anchor,
      consumerRoot: options.consumerRoot,
      tag: release.tag,
      executingModulePath: join(
        release.releaseDir,
        setupApi.releaseArtifactFileNames(release.tag).compiledEsm,
      ),
      runtimeOnly: true,
      ...(options.fault ? { fault: options.fault } : {}),
    });
  const runOracle = createRuntimeUpdateOracleRunner(() => fixture, installRuntime);

  const placeCanary7 = (root: string) => {
    for (const [rel, body] of [
      [SETTINGS, canary7SettingsRaw],
      [CODEX, canary7CodexHooksRaw],
    ] as const) {
      mkdirSync(join(root, rel, ".."), { recursive: true });
      writeFileSync(join(root, rel), body);
    }
  };
  // guard の移行後の bytes は U-RTUPD-012 が固定する。ここでは値と、記録 hook の bytes を見る。
  const expectClaudeMigrated = (root: string) => {
    const text = read(root, SETTINGS).toString("utf8");
    const parsed = JSON.parse(text) as {
      hooks: { PreToolUse: Array<{ hooks: Array<{ timeout: number; args: string[] }> }> };
    };
    expect(parsed.hooks.PreToolUse.map(({ hooks }) => [hooks[0]?.timeout, hooks[0]?.args])).toEqual(
      (["agent-guard", "work-guard"] as const).map((id) => [
        hookTimeoutSeconds(id),
        [...guardBootstrapHookArgs(id)],
      ]),
    );
    const afterGuards = (value: string) => value.slice(value.indexOf('"SessionStart"'));
    expect(afterGuards(text)).toBe(afterGuards(stopMigrated(postMigrated(canary7SettingsRaw))));
  };

  it("CANDIDATE-U-RECHOOKMIG-011: 版上げで guard と両 file の記録 hook が移り、written が順に 1 回ずつ並ぶ", async () => {
    let written: string[] | undefined;
    await runOracle({
      installUpdate: async (release, options) => {
        const result = await installRuntime(release, options);
        if (result.status === "installed") written = result.setup.written;
        return result;
      },
      beforeUpdate: ({ consumerRoot }) => placeCanary7(consumerRoot),
      afterUpdate: ({ consumerRoot }) => {
        expect(written?.map((path) => path.replaceAll("\\", "/"))).toEqual([SETTINGS, CODEX]);
        expectClaudeMigrated(consumerRoot);
        expect(read(consumerRoot, CODEX).toString("utf8")).toBe(codexMigrated());
      },
    });
  });

  it("CANDIDATE-U-RECHOOKMIG-012: 同じ Release の再実行で移り、もう 1 回では bytes 不変。runtime は変わらない", async () => {
    await runOracle({
      afterUpdate: async ({ consumerRoot, nextFixture, nextPointer }) => {
        placeCanary7(consumerRoot);
        const runtime = () => [
          runtimeUpdateActivePointer(consumerRoot).bytes,
          ...bundleDigests(nextPointer.bundlePath),
        ];
        const before = runtime();
        const replay = await installRuntime(nextFixture, { consumerRoot });
        expect(replay.status).toBe("already-installed");
        expect(
          replay.status === "already-installed" &&
            replay.written?.map((path) => path.replaceAll("\\", "/")),
        ).toEqual([SETTINGS, CODEX]);
        expectClaudeMigrated(consumerRoot);
        expect(read(consumerRoot, CODEX).toString("utf8")).toBe(codexMigrated());
        const once = [read(consumerRoot, SETTINGS), read(consumerRoot, CODEX)];
        await installRuntime(nextFixture, { consumerRoot });
        expect([read(consumerRoot, SETTINGS), read(consumerRoot, CODEX)]).toEqual(once);
        expect(runtime()).toEqual(before);
      },
    });
  });

  // spy が観測する path は 1 つなので、同じ場面を file ごとに 1 回ずつ観測する。
  it.each([
    [SETTINGS, 0],
    [CODEX, 1],
  ] as const)("CANDIDATE-U-RECHOOKMIG-013: Codex の前で失敗した後の再実行は Codex だけを書く (%s への rename は %i 回)", async (observed, renames) => {
    let failed = false;
    try {
      await runOracle({
        beforeUpdate: ({ consumerRoot }) => placeCanary7(consumerRoot),
        updateFault: (barrier) => {
          if (barrier === "afterClaudeRecordingMigration") throw new Error("injected");
        },
        expectUpdateError: async (error, { consumerRoot, nextFixture }) => {
          failed = true;
          expect(String(error)).toContain("consumer_runtime_indeterminate:post_publish");
          expectClaudeMigrated(consumerRoot);
          expect(read(consumerRoot, CODEX).toString("utf8")).toBe(canary7CodexHooksRaw);

          const pointer = runtimeUpdateActivePointer(consumerRoot);
          const state = () => {
            const settings = readFileWithBigStat(join(consumerRoot, SETTINGS));
            return [
              settings.bytes,
              settings.stat.mtimeNs,
              runtimeUpdateActivePointer(consumerRoot).bytes,
              ...bundleDigests(pointer.bundlePath),
            ];
          };
          const before = state();
          const replay = async () => {
            runtimePointerIo.settingsPath = join(realpathSync.native(consumerRoot), observed);
            runtimePointerIo.settingsDirectWrites = [];
            runtimePointerIo.settingsRenameCalls = [];
            runtimePointerIo.enabled = true;
            const result = await installRuntime(nextFixture, { consumerRoot });
            runtimePointerIo.enabled = false;
            expect(result).toMatchObject({ status: "already-installed" });
            expect(runtimePointerIo.settingsDirectWrites).toEqual([]);
            return runtimePointerIo.settingsRenameCalls.length;
          };
          expect(await replay()).toBe(renames);
          expect(read(consumerRoot, CODEX).toString("utf8")).toBe(codexMigrated());
          expect(state()).toEqual(before);
          expect(await replay()).toBe(0);
          expect(state()).toEqual(before);
        },
      });
    } finally {
      runtimePointerIo.enabled = false;
      runtimePointerIo.settingsPath = "";
    }
    expect(failed).toBe(true);
  });
});
