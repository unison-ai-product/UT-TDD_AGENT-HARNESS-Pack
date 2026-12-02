import { describe, expect, it } from "./support/hook-bounds.ts";
import { moduleLoadState } from "./support/human-free-acceptance-fixtures.ts";
import {
  allHookEntries,
  type HookConfig,
  LAUNCHER_REL,
  mutateHook,
  templateHookConfigs,
} from "./support/release-harness-development-red-fixture.ts";
import {
  assertStatic,
  loadModule,
  MODULE_PATH,
  MODULE_SPEC_RESOLVED,
} from "./support/release-harness-development-red-oracles.ts";

const [CLAUDE, CODEX] = templateHookConfigs() as [HookConfig, HookConfig];
const PROJECT_DIR = ["$", "{CLAUDE_PROJECT_DIR}"].join("");
const SOURCE_CLI = `${PROJECT_DIR}/src/cli.ts`;

describe("issue #2117 precondition: static fixture soundness (independent of the implementation)", () => {
  it("the implementation module, when present, loads (a load failure must not hide behind it.fails)", async () => {
    expect(["absent", "loaded"]).toContain(await moduleLoadState(MODULE_PATH, loadModule));
  });

  it("the import path of the implementation module resolves to src/setup (it must not point under tests/)", () => {
    expect(MODULE_SPEC_RESOLVED).toBe("/repo/src/setup/release-harness-development.ts");
  });

  it("the generated hook configs have 7 Claude and 5 Codex commands, all via the launcher", () => {
    expect(allHookEntries(CLAUDE)).toHaveLength(7);
    expect(allHookEntries(CODEX)).toHaveLength(5);
    for (const config of [CLAUDE, CODEX]) {
      expect(config.text).toContain(LAUNCHER_REL);
      expect(config.text).not.toMatch(/src\/cli\.ts|\.claude\/hooks\/[a-z-]+\.ts/);
    }
  });

  it("mutateHook rewrites exactly one hook and leaves the others as generated", () => {
    const mutated = mutateHook(CLAUDE, "work-guard", (entry) => {
      entry.args = [SOURCE_CLI, "hook", "work-guard"];
    });
    expect(allHookEntries(mutated)).toHaveLength(7);
    expect(mutated.text.match(/src\/cli\.ts/g)).toHaveLength(1);
  });
});

describe("issue #2117 Red: static resolution (RELDEV-001, 006)", () => {
  it.fails("CANDIDATE-U-RELDEV-001: the generated Claude and Codex configs resolve to the launcher only", async () => {
    expect(await assertStatic([CLAUDE, CODEX])).toEqual([]);
  });

  it.fails("CANDIDATE-U-RELDEV-001: one source-wired command among the generated ones is reported (not only a representative)", async () => {
    const last = mutateHook(CLAUDE, "subagent-stop", (entry) => {
      entry.args = [SOURCE_CLI, "hook", "subagent-stop"];
    });
    const findings = await assertStatic([last, CODEX]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.path).toBe(".claude/settings.json");
    expect(findings[0]?.command).toContain("src/cli.ts");
  });

  it.fails("CANDIDATE-U-RELDEV-001: a development-code path passed as an argument next to the launcher is reported", async () => {
    const withArg = mutateHook(CLAUDE, "session-log: session start", (entry) => {
      entry.args = [...(entry.args ?? []), SOURCE_CLI];
    });
    const findings = await assertStatic([withArg, CODEX]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.path).toBe(".claude/settings.json");
  });

  it.fails("CANDIDATE-U-RELDEV-001: a Codex command that runs .claude/hooks/*.ts directly is reported", async () => {
    const codex = mutateHook(CODEX, "work-guard", (entry) => {
      entry.command = "node .claude/hooks/work-guard.ts";
    });
    const findings = await assertStatic([CLAUDE, codex]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.path).toBe(".codex/hooks.json");
    expect(findings[0]?.command).toContain(".claude/hooks/work-guard.ts");
  });

  it.fails("CANDIDATE-U-RELDEV-001: a command with no development path but another entry point is reported", async () => {
    const claude = mutateHook(CLAUDE, "session-log: session start", (entry) => {
      entry.args = ["-e", "process.exit(0)"];
    });
    const codex = mutateHook(CODEX, "work-guard", (entry) => {
      entry.command = "node scripts/other-entry.mjs hook work-guard";
    });
    const findings = await assertStatic([claude, codex]);
    expect(findings.map((finding) => finding.path).sort()).toEqual([
      ".claude/settings.json",
      ".codex/hooks.json",
    ]);
  });

  it.fails("CANDIDATE-U-RELDEV-006: the verdict does not depend on where the development code lives", async () => {
    // 設定は src/ の path に依存しないので、置き場が変わっても結果は同じ (空)。
    expect(await assertStatic([CLAUDE, CODEX])).toEqual([]);
    const moved = mutateHook(CLAUDE, "work-guard", (entry) => {
      entry.args = [`${PROJECT_DIR}/product/engine/cli.ts`, "hook", "work-guard"];
    });
    const findings = await assertStatic([moved, CODEX]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.command).toContain("product/engine/cli.ts");
  });
});
