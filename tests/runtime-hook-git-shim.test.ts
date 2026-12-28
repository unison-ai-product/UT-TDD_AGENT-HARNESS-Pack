import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canonicalProjectIdentityBytes } from "../src/kernel/project-identity.ts";
import { ensureHarnessSchema } from "../src/state-db/maintenance.ts";
import sourceProfile from "./fixtures/hook-git-source-profile.json" with { type: "json" };
import {
  classifyHookGitCommand,
  summarizeHookGitSources,
} from "./support/hook-git-command-profile.ts";
import { deriveHookGitFileExemptions } from "./support/hook-git-derived-exemptions.ts";
import { readHookGitInvocations } from "./support/hook-git-entry-closure.ts";
import {
  compareHookGitExemptions,
  hookGitReasonedExemptions,
} from "./support/hook-git-file-exemptions.ts";
import { gitFixture } from "./support/runtime-hook-git-fixture.ts";
import { createRuntimeGitShim } from "./support/runtime-hook-git-shim.ts";
import { removeTestTree } from "./support/temp-tree.ts";
import { workspaceRead } from "./support/workspace-roots.ts";

// The isolated Windows shim starts a managed process for each observed Git launch.
const hookProcessTimeoutMs = 180_000;
const suiteTimeoutMs = 8 * hookProcessTimeoutMs;

type HookRun = {
  event: string;
  matcher?: string;
  entry: string;
  status: number | null;
  stderr: string;
  error?: string;
  calls: ReturnType<ReturnType<typeof createRuntimeGitShim>["read"]>;
};

function inputFor(event: string, matcher: string | undefined, sessionId: string): string {
  let toolName = "Edit";
  let toolInput: Record<string, string> = { file_path: "safe.txt" };
  if (event === "PostToolUse") {
    toolName = "Bash";
    toolInput = { command: "git commit -m fixture" };
  } else if (matcher === "Agent|Task") {
    toolName = "Agent";
    toolInput = { subagent_type: "general-purpose", model: "sonnet" };
  }
  return JSON.stringify({
    hook_event_name: event,
    session_id: sessionId,
    source: "startup",
    stop_hook_active: false,
    tool_name: toolName,
    tool_input: toolInput,
    agent_id: "hgit-006-agent",
    agent_type: "general-purpose",
    transcript_path: "transcript.jsonl",
    tool_response: { success: true },
  });
}

describe("HGIT-006 runtime Git environment regression", () => {
  let fixture: ReturnType<typeof gitFixture>;
  let runs: HookRun[] = [];
  let derivedExemptions: ReturnType<typeof deriveHookGitFileExemptions>["exemptions"] = [];

  beforeAll(() => {
    const root = workspaceRead({
      id: "HGIT-006",
      mode: "isolated_fixture",
      root: process.env.UT_TDD_TEST_EXECUTION_ROOT,
      reason: "Run the actual registered hook entries from the writable test execution snapshot.",
    });
    const invocations = readHookGitInvocations(root);
    derivedExemptions = deriveHookGitFileExemptions(
      root,
      [...new Set(invocations.map(({ entry }) => entry))],
      undefined,
      hookGitReasonedExemptions,
    ).exemptions;
    fixture = gitFixture();
    const { repo, git } = fixture;
    git(["remote", "add", "origin", "https://github.com/hgit/fixture.git"]);
    writeFileSync(join(repo, "ut-tdd.project.json"), canonicalProjectIdentityBytes("hgit/fixture"));
    writeFileSync(join(repo, "safe.txt"), "committed safe target\n", "utf8");
    git(["add", "ut-tdd.project.json", "safe.txt"]);
    git(["commit", "-qm", "hook Git fixture baseline"]);
    ensureHarnessSchema(repo);

    const shim = createRuntimeGitShim(join(fixture.root, "git-shim"), root);
    const env: NodeJS.ProcessEnv = { ...fixture.env, GIT_OPTIONAL_LOCKS: "1" };
    for (const key of Object.keys(env)) if (key.toLowerCase() === "path") delete env[key];
    Object.assign(env, shim.env);

    runs = invocations.map((invocation, index) => {
      const before = shim.read().length;
      const hookEnv = { ...env };
      if (invocation.args.includes("claude-memory-wake")) {
        hookEnv.CLAUDE_CODE_ENTRYPOINT = "claude-vscode";
      }
      const result = spawnSync(
        process.execPath,
        [join(root, invocation.entry), ...invocation.args],
        {
          cwd: repo,
          env: { ...hookEnv, UT_TDD_CLAUDE_WAKE_MAX_MS: "10", UT_TDD_CLAUDE_WAKE_POLL_MS: "10" },
          input: inputFor(invocation.event, invocation.matcher, `hgit-006-${index}`),
          encoding: "utf8",
          timeout: hookProcessTimeoutMs,
          windowsHide: true,
        },
      );
      return {
        event: invocation.event,
        ...(invocation.matcher !== undefined && { matcher: invocation.matcher }),
        entry: invocation.entry,
        status: result.status,
        stderr: result.stderr ?? "",
        ...(result.error && { error: result.error.message }),
        calls: shim.read().slice(before),
      };
    });
  }, suiteTimeoutMs);

  afterAll(() => {
    if (fixture) removeTestTree(fixture.root);
  });

  it("keeps the reconciled source-profile counts tied to captured records", () => {
    expect(sourceProfile.expected).toEqual({
      schemaCommit: { launches: 37, readSites: 8, writes: 0 },
      packSmall: { launches: 40, readSites: 7, writes: 0 },
      catalogWorkerFull: { launches: 12, readSites: 3, writes: 0 },
      combined: { launches: 89, readSites: 10, writes: 0 },
    });
    const siteCounts: Record<string, number> = {};
    let combinedLaunches = 0;
    for (const [name, trial] of Object.entries(sourceProfile.trials)) {
      const launchCount = trial.records.reduce((sum, record) => sum + record.count, 0);
      const sources = new Set(trial.records.map(({ source }) => source));
      expect(launchCount, name).toBe(trial.launches);
      expect(sources.size, name).toBe(trial.sources);
      for (const record of trial.records) {
        expect(classifyHookGitCommand(record.argv), `${name}: ${record.source}`).toBe("read");
        siteCounts[record.source] = (siteCounts[record.source] ?? 0) + record.count;
      }
      combinedLaunches += launchCount;
    }
    expect(sourceProfile.trials["schema-commit"]).toMatchObject({ launches: 37, sources: 8 });
    expect(sourceProfile.trials.pack).toMatchObject({ launches: 40, sources: 7 });
    expect(sourceProfile.trials["catalog-worker-v2"]).toMatchObject({ launches: 12, sources: 3 });
    expect(Object.keys(siteCounts).sort()).toEqual(
      Object.keys(sourceProfile.sourceSiteUnion).sort(),
    );
    expect(siteCounts).toEqual(sourceProfile.sourceSiteUnion);
    expect(combinedLaunches).toBe(89);
    expect(sourceProfile.writeCalls).toEqual([]);
  });

  it("runs every settings entry and observes a safe matched Git read", () => {
    for (const run of runs) {
      expect(run.error, run.event).toBeUndefined();
      expect(run.status, `${run.event} ${run.entry}: ${run.stderr}`).toBe(0);
      if (run.event === "SessionStart") {
        expect(run.stderr).not.toContain("session-start digest DEGRADED");
      }
    }
    expect(runs.flatMap(({ calls }) => calls).length).toBeGreaterThan(0);

    const safeEdit = runs.find(
      ({ event, matcher }) => event === "PreToolUse" && matcher === "Edit|Write|MultiEdit",
    );
    expect(safeEdit?.status).toBe(0);
    expect(
      safeEdit?.calls.some(
        ({ args, site }) =>
          args.includes("status") &&
          args.includes("--porcelain") &&
          site?.path === "src/git/hook-read-only-git.ts" &&
          Number.isSafeInteger(site.line) &&
          site.line > 0,
      ),
    ).toBe(true);
  });

  it("rejects runtime Git calls from sites exempted as outside the hook path", () => {
    expect(
      compareHookGitExemptions(
        runs.flatMap(({ calls }) => calls),
        derivedExemptions,
      ),
    ).toEqual([]);
  });

  it("classifies every observed Git argv fail-closed and retains runner attribution", () => {
    const calls = runs.flatMap(({ calls }) => calls);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter(({ args }) => classifyHookGitCommand(args) !== "read")).toEqual([]);
    expect(calls.some(({ site }) => site === null)).toBe(false);
    expect(summarizeHookGitSources(calls).reduce((total, source) => total + source.count, 0)).toBe(
      calls.length,
    );
    expect(classifyHookGitCommand(["status", "--porcelain"])).toBe("read");
    expect(classifyHookGitCommand(["remote", "get-url", "origin"])).toBe("read");
    expect(
      classifyHookGitCommand([
        "-C",
        "C:/fixture",
        "ls-files",
        "-s",
        "--",
        "dev/docs/governance/vmodel-source-manifest.md",
      ]),
    ).toBe("read");
    expect(classifyHookGitCommand(["-c", "core.pager=malicious", "status", "--porcelain"])).toBe(
      "write",
    );
    expect(classifyHookGitCommand(["status", "--porcelain", "--ignored"])).toBe("write");
    expect(classifyHookGitCommand(["push", "origin", "HEAD"])).toBe("write");
    expect(classifyHookGitCommand(["unknown-subcommand"])).toBe("write");
  });

  it("CANDIDATE-U-HGIT-006 every hook Git launch receives the runner's optional-lock env", () => {
    const calls = runs.flatMap(({ calls }) => calls);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(({ optionalLocks }) => optionalLocks === "0")).toBe(true);
    expect(calls.every(({ site }) => site?.path === "src/git/hook-read-only-git.ts")).toBe(true);
  });
});
