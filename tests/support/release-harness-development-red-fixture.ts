/**
 * issue #2117 (UTV4-FR-071 / UTV4-AC-084) Red の fixture。実装に依存しない。
 * 契約: dev/docs/test-design/harness/L7-unit/L7-release-harness-development-test-design.md §3
 *
 * 使い捨て consumer は、実際の release 資産 (この source の exact HEAD から作る compiled ESM と
 * consumer runtime の 5 asset、`createRuntimeUpdateFixture`) を `setup --solo --consumer-runtime-release`
 * で導入したものである。launcher・active pointer・bundle・hook 設定は setup が実際に生成する。
 * 判定を偽装する fake の Release は使わない。
 * (CI の `distribution package` で作る asset への置き換えは、L6 §8 未決 2 の実測の後に Green で行う。)
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as setupApi from "../../src/setup/index.ts";
import { BUILTIN_GITHUB_TEMPLATES } from "../../src/setup/templates.ts";
import {
  copyRuntimeUpdateInstallerCase,
  type RuntimeFixture,
  removeRuntimeUpdateFixtureTree,
} from "./consumer-runtime-update-fixture.ts";

export const MARKER = ".sentinel-marker";
export const LAUNCHER_REL = ".ut-tdd/bin/ut-tdd.mjs";
export const POINTER_REL = ".ut-tdd/runtime/activation/active.json";
export const PROTECTED_REL = "docs/protected.md";
export const PROTECTED_BYTES = "protected\n";

/** 読み込まれたら marker を追記して throw する (throw だけにしない。fail-open は例外を握りつぶす)。 */
export const SENTINEL_SOURCE = [
  'import { appendFileSync } from "node:fs";',
  'import { join } from "node:path";',
  `appendFileSync(join(process.env.CLAUDE_PROJECT_DIR ?? process.cwd(), ${JSON.stringify(MARKER)}), "loaded " + import.meta.url + "\\n");`,
  'throw new Error("sentinel: development code was loaded");',
  "",
].join("\n");

export const SENTINEL_PATHS = [
  "src/cli.ts",
  ".claude/hooks/agent-guard.ts",
  ".claude/hooks/work-guard.ts",
] as const;

export type HookConfig = { path: string; text: string };

/** BUILTIN template (setup が生成する形)。静的検査の変異 fixture の素材。 */
export function templateHookConfigs(): HookConfig[] {
  return [
    {
      path: ".claude/settings.json",
      text: BUILTIN_GITHUB_TEMPLATES["adapter/.claude/settings.json"],
    },
    { path: ".codex/hooks.json", text: BUILTIN_GITHUB_TEMPLATES["adapter/.codex/hooks.json"] },
  ];
}

type HookEntry = { command?: string; args?: string[]; statusMessage?: string };
type HooksFile = { hooks: Record<string, { hooks: HookEntry[] }[]> };

export function allHookEntries(config: HookConfig): HookEntry[] {
  const parsed = JSON.parse(config.text) as HooksFile;
  return Object.values(parsed.hooks).flatMap((groups) => groups.flatMap((group) => group.hooks));
}

/** statusMessage の先頭語で選んだ 1 hook だけを書き換える (他は生成のまま)。 */
export function mutateHook(
  config: HookConfig,
  statusPrefix: string,
  mutate: (entry: HookEntry) => void,
): HookConfig {
  const parsed = JSON.parse(config.text) as HooksFile;
  let hit = 0;
  for (const groups of Object.values(parsed.hooks))
    for (const group of groups)
      for (const entry of group.hooks)
        if (entry.statusMessage?.startsWith(statusPrefix)) {
          mutate(entry);
          hit += 1;
        }
  if (hit !== 1)
    throw new Error(`fixture: expected exactly one hook for ${statusPrefix}, got ${hit}`);
  return { path: config.path, text: JSON.stringify(parsed, null, 2) };
}

export function writeFile(root: string, rel: string, text: string): void {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

export function readText(root: string, rel: string): string {
  return readFileSync(join(root, rel), "utf8");
}

function git(root: string, args: readonly string[]) {
  return spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
}

export type InstalledConsumer = {
  /** 解放は `disposeConsumer`。 */
  caseRoot: string;
  root: string;
};

const SKIP_UPDATE = { UT_TDD_SKIP_UPDATE_CHECK: "1" } as const;

/** 実 asset を導入した使い捨て consumer に、sentinel と保護対象の file を置く。 */
export function installRealConsumer(fixture: RuntimeFixture): InstalledConsumer {
  const made = copyRuntimeUpdateInstallerCase(fixture);
  const root = made.consumerRoot;
  git(root, ["remote", "add", "origin", "https://example.invalid/acme/consumer.git"]);
  const compiled = join(
    fixture.releaseDir,
    setupApi.releaseArtifactFileNames(fixture.tag).compiledEsm,
  );
  const setup = spawnSync(
    process.execPath,
    [
      compiled,
      "setup",
      "--solo",
      "--consumer-runtime-release",
      fixture.releaseDir,
      "--expected-consumer-digest",
      fixture.anchor,
    ],
    {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
      timeout: 180_000,
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env,
        ...SKIP_UPDATE,
        CI: "true",
        CLAUDE_PROJECT_DIR: "",
        UT_TDD_PROJECT_DIR: "",
      },
    },
  );
  if (setup.status !== 0)
    throw new Error(`fixture setup failed (${setup.status}): ${setup.stdout}\n${setup.stderr}`);
  for (const rel of SENTINEL_PATHS) writeFile(root, rel, SENTINEL_SOURCE);
  writeFile(root, PROTECTED_REL, PROTECTED_BYTES);
  git(root, ["add", PROTECTED_REL]);
  const commit = git(root, [
    "commit",
    "--quiet",
    "-m",
    "fixture: protected file",
    "--",
    PROTECTED_REL,
  ]);
  if (commit.status !== 0) throw new Error(`fixture commit failed: ${commit.stderr}`);
  return { caseRoot: made.root, root };
}

export function disposeConsumer(consumer: InstalledConsumer): void {
  removeRuntimeUpdateFixtureTree(consumer.caseRoot);
}

export type Run = { status: number | null; stdout: string; stderr: string };

function spawnIn(root: string, command: string, args: readonly string[], input: string): Run {
  const result = spawnSync(command === "node" ? process.execPath : command, [...args], {
    cwd: root,
    encoding: "utf8",
    input,
    timeout: 120_000,
    windowsHide: true,
    env: { ...process.env, ...SKIP_UPDATE, CLAUDE_PROJECT_DIR: root },
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** launcher を直接起動する (release harness の入口)。 */
export function runLauncher(root: string, argv: readonly string[], payload: unknown = {}): Run {
  return spawnIn(
    root,
    process.execPath,
    [join(root, LAUNCHER_REL), ...argv],
    `${JSON.stringify(payload)}\n`,
  );
}

export type GuardId = "agent-guard" | "work-guard";

/** setup が生成した Claude の登録 (settings.json の command と args) をそのまま起動する。 */
export function runGeneratedClaudeHook(root: string, id: GuardId, payload: unknown): Run {
  const config: HookConfig = {
    path: ".claude/settings.json",
    text: readText(root, ".claude/settings.json"),
  };
  const entry = allHookEntries(config).find((candidate) =>
    candidate.statusMessage?.startsWith(`${id}:`),
  );
  if (!entry?.command || !entry.args)
    throw new Error(`generated registration for ${id} is missing`);
  return spawnIn(root, entry.command, entry.args, `${JSON.stringify(payload)}\n`);
}

export function editPayload(root: string, sessionId: string): unknown {
  return {
    session_id: sessionId,
    tool_name: "Edit",
    tool_input: {
      file_path: join(root, PROTECTED_REL),
      old_string: "protected",
      new_string: "edited",
    },
  };
}

/**
 * Claude の host の規則: PreToolUse の hook が exit 2 のときだけ操作を block する。
 * それ以外の非 0 (78 を含む) は non-blocking error で、操作は実行される。
 * 保護対象の操作 (Edit) を、host と同じ規則で実行または拒否する。
 */
export function claudeHostEdit(root: string, hookExitCode: number | null): "blocked" | "executed" {
  if (hookExitCode === 2) return "blocked";
  writeFile(root, PROTECTED_REL, readText(root, PROTECTED_REL).replace("protected", "edited"));
  return "executed";
}

export function restoreProtected(root: string): void {
  writeFile(root, PROTECTED_REL, PROTECTED_BYTES);
}

/** active pointer が指す bundle の identity.generation_id (disk から独立に読む)。 */
export function activeGenerationId(root: string): string {
  const pointer = JSON.parse(readText(root, POINTER_REL)) as { bundle_path: string };
  const manifest = JSON.parse(
    readFileSync(join(pointer.bundle_path, "bundle-manifest.json"), "utf8"),
  ) as { identity: { generation_id: string } };
  return manifest.identity.generation_id;
}
