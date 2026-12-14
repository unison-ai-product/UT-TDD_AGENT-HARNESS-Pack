/**
 * issue #2266 Red: 版上げでの canary.7 の記録 hook の timeout の移行 (`migrateCanary7RecordingHooks`)。
 * 契約: docs/design/harness/L6-function-design/recording-hook-timeout-upgrade-migration.md
 * test-design: docs/test-design/harness/L7-recording-hook-timeout-upgrade-migration-test-design.md の
 * CANDIDATE-U-RECHOOKMIG-001・003〜010 の Claude 側 (`.claude/settings.json`)。
 * 保留: 002・006 の Codex 側 (`.codex/hooks.json`)。L6 §5 の実 bytes の fixture
 * (tests/support/canary7-codex-hooks.ts) が手に入るまで Red にしない。011〜013 は update / replay の経路。
 *
 * 比較は bytes で行う。JSON.parse の値の比較は、file 全体の再 serialize で通ってしまうため使わない。
 * 実装 (Green) の PR で `it.fails` を `it` に戻す。実装が無い間は、各 oracle の最初の assertion
 * (関数が存在すること) で赤になる。fixture の健全性は、実装に依存しない通常テストで先に確かめる。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { hookTimeoutSeconds } from "../src/lint/project-hook.ts";
import { canary7SettingsRaw } from "./support/canary7-claude-settings.ts";

type Migrate = (repoRoot: string) => string[];

const MODULE_SPEC = ["..", "src", "setup", "consumer-claude-guard-migration.ts"].join("/");
const SETTINGS = ".claude/settings.json";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function loadMigrate(): Promise<Migrate> {
  const mod = (await import(/* @vite-ignore */ MODULE_SPEC)) as {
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

it("fixture: canary.7 の記録 hook の断片はそれぞれ一意に 1 回出る (前提の健全性)", () => {
  for (const from of [POST_TIMEOUT, STOP_TIMEOUT, POST_STATUS, STOP_STATUS]) {
    expect(canary7SettingsRaw.split(from).length - 1).toBe(1);
  }
});

it("fixture: 移行先の予算は記録 hook 60 である (本 Red の期待値の前提)", () => {
  expect(hookTimeoutSeconds("post-tool-use")).toBe(60);
  expect(hookTimeoutSeconds("session-summary")).toBe(60);
});

it("probe: この host で symlink を作れる (CANDIDATE-U-RECHOOKMIG-010d の前提)", () => {
  const root = repo({ "target.json": "{}" });
  symlinkSync(join(root, "target.json"), join(root, "link.json"));
  expect(readFileSync(join(root, "link.json"), "utf8")).toBe("{}");
});

it.fails("CANDIDATE-U-RECHOOKMIG-001: PostToolUse と Stop の session summary だけが bytes で 60 に移る", async () => {
  const migrate = await loadMigrate();
  const root = repo({ [SETTINGS]: canary7SettingsRaw });
  expect(migrate(root)).toEqual([SETTINGS]);
  expect(
    read(root, SETTINGS).equals(Buffer.from(stopMigrated(postMigrated(canary7SettingsRaw)))),
  ).toBe(true);
});

it.fails("CANDIDATE-U-RECHOOKMIG-003: 2 回続けて呼ぶと、1 回目は移行し、2 回目は空で bytes 不変 (冪等)", async () => {
  const migrate = await loadMigrate();
  const root = repo({ [SETTINGS]: canary7SettingsRaw });
  expect(migrate(root)).toEqual([SETTINGS]);
  const once = read(root, SETTINGS);
  expect(migrate(root)).toEqual([]);
  expect(read(root, SETTINGS).equals(once)).toBe(true);
});

it.fails("CANDIDATE-U-RECHOOKMIG-004: CRLF の file では移行した entry も \\r\\n で、他の bytes は不変", async () => {
  const migrate = await loadMigrate();
  const crlf = canary7SettingsRaw.replace(/\n/g, "\r\n");
  const root = repo({ [SETTINGS]: crlf });
  expect(migrate(root)).toEqual([SETTINGS]);
  const expected = stopMigrated(postMigrated(canary7SettingsRaw)).replace(/\n/g, "\r\n");
  expect(read(root, SETTINGS).equals(Buffer.from(expected))).toBe(true);
});

it.fails("CANDIDATE-U-RECHOOKMIG-005: PostToolUse が 30 (利用者の値) なら動かず、Stop の session summary だけが移る", async () => {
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

it.fails("CANDIDATE-U-RECHOOKMIG-006: Claude の記録 hook が canary.8〜10 の 30 なら、戻り値は空で bytes 不変", async () => {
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

it.fails("CANDIDATE-U-RECHOOKMIG-007: 公開していない statusMessage (現行の文言) の Stop は動かず、PostToolUse だけが移る", async () => {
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

it.fails("CANDIDATE-U-RECHOOKMIG-008: 利用者が足したフィールド (async) を持つ PostToolUse は動かず、Stop だけが移る", async () => {
  const migrate = await loadMigrate();
  const raw = swap(canary7SettingsRaw, POST_STATUS, `${POST_STATUS},\n            "async": false`);
  const root = repo({ [SETTINGS]: raw });
  expect(migrate(root)).toEqual([SETTINGS]);
  expect(read(root, SETTINGS).equals(Buffer.from(stopMigrated(raw)))).toBe(true);
});

it.fails("CANDIDATE-U-RECHOOKMIG-009: timeout の key が重複し、後の値が 5 の PostToolUse は bytes 不変 (token 数が違う)", async () => {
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

it.fails("CANDIDATE-U-RECHOOKMIG-010a: 不正な JSON は例外にせず、戻り値は空で bytes 不変", async () => {
  const migrate = await loadMigrate();
  const bad = "{ not json";
  const root = repo({ [SETTINGS]: bad });
  expect(migrate(root)).toEqual([]);
  expect(read(root, SETTINGS).equals(Buffer.from(bad))).toBe(true);
});

it.fails("CANDIDATE-U-RECHOOKMIG-010b: 不正な UTF-8 は例外にせず、戻り値は空で bytes 不変", async () => {
  const migrate = await loadMigrate();
  const bad = Buffer.from([0x7b, 0xff, 0xfe, 0x7d]);
  const root = repo({ [SETTINGS]: bad });
  expect(migrate(root)).toEqual([]);
  expect(read(root, SETTINGS).equals(bad)).toBe(true);
});

it.fails("CANDIDATE-U-RECHOOKMIG-010c: hooks.PostToolUse と hooks.Stop が無い file は、戻り値は空で bytes 不変", async () => {
  const migrate = await loadMigrate();
  const raw = `${JSON.stringify({ hooks: { PreToolUse: [] } }, null, 2)}\n`;
  const root = repo({ [SETTINGS]: raw });
  expect(migrate(root)).toEqual([]);
  expect(read(root, SETTINGS).equals(Buffer.from(raw))).toBe(true);
});

it.fails("CANDIDATE-U-RECHOOKMIG-010d: symlink の .claude/settings.json は、戻り値は空で、先の file も bytes 不変", async () => {
  const migrate = await loadMigrate();
  const root = repo({ "outside/settings.json": canary7SettingsRaw });
  mkdirSync(join(root, ".claude"), { recursive: true });
  symlinkSync(join(root, "outside", "settings.json"), join(root, SETTINGS));
  expect(migrate(root)).toEqual([]);
  expect(read(root, "outside/settings.json").equals(Buffer.from(canary7SettingsRaw))).toBe(true);
});
