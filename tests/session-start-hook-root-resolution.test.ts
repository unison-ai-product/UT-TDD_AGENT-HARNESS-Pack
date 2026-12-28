import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveLiveClaudeTarget } from "../src/runtime/claude-memory-wake.ts";
import { resolveProjectMemoryRoot } from "../src/runtime/project-memory-root.ts";
import { defaultHarnessDbPath, openHarnessDb } from "../src/state-db/index.ts";
import { migrate } from "../src/state-db/migration.ts";
import { heavyAfterAll, heavyBeforeAll } from "./support/hook-bounds.ts";
import { ensureTrackedProjectIdentity } from "./support/project-identity-fixture.ts";
import {
  type Command,
  IDENTITY_READ,
  summarizeRootReads,
  TOPOLOGY,
} from "./support/session-start-root-reads.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const SESSION_ID = "session-start-hook-root-resolution";

describe("SessionStart with the session id from hook stdin", () => {
  const runs: Record<string, { root: string; start: SpawnSyncReturns<string>; reads: string[][] }> =
    {};

  function startFromHook(name: "registered" | "registration-failed"): void {
    const root = realpathSync(mkdtempSync(join(tmpdir(), `ut-session-start-hook-${name}-`)));
    ensureTrackedProjectIdentity(root, `fixture/session-start-hook-${name}`);
    if (name === "registration-failed") {
      const project = resolveProjectMemoryRoot(root);
      if (!project.ok) throw new Error(project.reason);
      // 登録先の directory と同じ名前の file を置き、解決は成功させて登録だけを失敗させる。
      mkdirSync(project.runtimeBusRoot, { recursive: true });
      writeFileSync(join(project.runtimeBusRoot, "claude-memory-wake"), "", "utf8");
    }
    const db = openHarnessDb(defaultHarnessDbPath(root), { repoRoot: root });
    try {
      migrate(db);
    } finally {
      db.close();
    }
    const start = spawnSync(
      process.execPath,
      [
        "--import",
        pathToFileURL(resolve("dev/tests/support/session-start-identity-preload.mjs")).href,
        resolve("src/cli.ts"),
        "session",
        "start",
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          CLAUDE_CODE_ENTRYPOINT: "claude-vscode",
          CLAUDE_PROJECT_DIR: "",
          UT_TDD_DISABLE_CLAUDE_MEMORY_WAKE: "0",
          UT_TDD_PROJECT_DIR: root,
          UT_TDD_SKIP_UPDATE_CHECK: "1",
          GIT_CONFIG_COUNT: "0",
        },
        input: JSON.stringify({
          hook_event_name: "SessionStart",
          session_id: SESSION_ID,
          source: "startup",
        }),
        windowsHide: true,
        timeout: 60_000,
      },
    );
    if (start.error) throw start.error;
    const commands = readFileSync(join(root, "session-start-commands.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as Command);
    runs[name] = { root, start, reads: summarizeRootReads(commands) };
  }

  heavyBeforeAll("db", () => startFromHook("registered"));
  heavyBeforeAll("db", () => startFromHook("registration-failed"));
  heavyAfterAll("teardown", () => {
    for (const run of Object.values(runs)) removeTestTree(run.root);
  });

  it("P-PMEMROOT-006: registers the hook session and keeps SessionStart running when registration fails", () => {
    for (const { start } of Object.values(runs)) {
      expect({ status: start.status, stderr: start.stderr }).toMatchObject({ status: 0 });
      expect(start.stdout).toContain("session-start digest");
      expect(start.stdout).toContain(`session-log: start ${SESSION_ID}`);
    }
    const failure = "claude-memory-wake: SessionStart registration failed";
    expect(runs.registered.start.stderr).not.toContain(failure);
    expect(resolveLiveClaudeTarget(runs.registered.root)).toMatchObject({
      ok: true,
      sessionId: SESSION_ID,
    });
    expect(runs["registration-failed"].start.stderr).toContain(failure);
  });

  it.each([
    "registered",
    "registration-failed",
  ])("P-PMEMROOT-006: resolves the project root once from hook stdin (%s)", (name) => {
    expect(runs[name].reads).toEqual([[...TOPOLOGY, ...IDENTITY_READ]]);
  });
});
