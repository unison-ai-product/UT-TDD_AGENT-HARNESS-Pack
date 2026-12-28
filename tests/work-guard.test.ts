import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  evaluateProviderMemoryWrite,
  evaluateWorkGuard,
  evaluateWorkGuardTargets,
  extractEditTargets,
  normalizeRepoRelative,
  resolveForeignEditOverride,
} from "../src/runtime/work-guard.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const hookRepoRoot = process.cwd();
const workGuardHook = join(hookRepoRoot, ".claude", "hooks", "work-guard.ts");

/** work-guard hook を temp repo の cwd で node 直起動する (PR-C AC-1: 実発火 oracle = node)。 */
function runWorkGuardHook(cwd: string, input: unknown) {
  const stdin = JSON.stringify(input);
  return spawnSync("node", [workGuardHook], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: cwd },
    input: stdin,
    windowsHide: true,
  });
}

describe("work guard (PLAN-L7-114) — 作業衝突ガードレール", () => {
  it("blocks editing an uncommitted file this session never touched (他ランタイムの in-flight)", () => {
    const result = evaluateWorkGuard({
      targetPath: "src/plan/lint.ts",
      uncommittedFiles: ["src/plan/lint.ts", "src/feedback/surface.ts"],
      sessionTouchedFiles: ["src/feedback/surface.ts"],
      bypass: false,
    });
    expect(result.decision).toBe("block");
    expect(result.reason).toBe("foreign-uncommitted");
    expect(result.message).toContain("src/plan/lint.ts");
  });

  it("passes editing a file this session already touched (自分の作業の継続)", () => {
    const result = evaluateWorkGuard({
      targetPath: "src/feedback/surface.ts",
      uncommittedFiles: ["src/feedback/surface.ts"],
      sessionTouchedFiles: ["src/feedback/surface.ts"],
      bypass: false,
    });
    expect(result.decision).toBe("pass");
    expect(result.reason).toBe("clean-or-own");
  });

  it("passes editing a clean (committed) file not in the uncommitted set", () => {
    const result = evaluateWorkGuard({
      targetPath: "src/cli.ts",
      uncommittedFiles: ["src/plan/lint.ts"],
      sessionTouchedFiles: [],
      bypass: false,
    });
    expect(result.decision).toBe("pass");
  });

  it("passes a foreign uncommitted file only when override is set (+evidence)", () => {
    const base = {
      targetPath: "src/plan/lint.ts",
      uncommittedFiles: ["src/plan/lint.ts"],
      sessionTouchedFiles: [],
    };
    expect(evaluateWorkGuard({ ...base, bypass: false }).decision).toBe("block");
    expect(evaluateWorkGuard({ ...base, bypass: true }).decision).toBe("pass");
    expect(evaluateWorkGuard({ ...base, bypass: true }).reason).toBe("bypass");
  });

  it("passes when there is no target path (fail-open, not our concern)", () => {
    expect(
      evaluateWorkGuard({
        targetPath: "",
        uncommittedFiles: ["src/plan/lint.ts"],
        sessionTouchedFiles: [],
        bypass: false,
      }).decision,
    ).toBe("pass");
  });

  it("normalizes Windows absolute paths and backslashes to repo-relative", () => {
    const repoRoot = "C:\\Users\\dev\\UT-TDD-agent-harness";
    expect(
      normalizeRepoRelative("C:\\Users\\dev\\UT-TDD-agent-harness\\src\\plan\\lint.ts", repoRoot),
    ).toBe("src/plan/lint.ts");
    expect(normalizeRepoRelative("./src/feedback/surface.ts", repoRoot)).toBe(
      "src/feedback/surface.ts",
    );
    expect(normalizeRepoRelative("src/cli.ts", repoRoot)).toBe("src/cli.ts");
    // Regression: session-log target は "Write <abspath>" の tool 名プレフィックス付きで記録される。
    // repoRoot を部分一致で探さないと prefix で外れ、自分の touch を見落として全 uncommitted を誤 block する。
    expect(
      normalizeRepoRelative(
        "Write C:\\Users\\dev\\UT-TDD-agent-harness\\src\\runtime\\attempt-escalation.ts",
        repoRoot,
      ),
    ).toBe("src/runtime/attempt-escalation.ts");
  });

  it("blocks the real collision shape from this session (Codex's surface.ts vs my plan/lint.ts)", () => {
    // 実際に起きた衝突: Codex が触っていた src/plan/lint.ts を私が未 touch のまま編集しようとする。
    const repoRoot = "C:/repo";
    const target = normalizeRepoRelative("C:/repo/src/plan/lint.ts", repoRoot);
    const result = evaluateWorkGuard({
      targetPath: target,
      uncommittedFiles: ["src/plan/lint.ts", "dev/tests/plan-lint.test.ts"],
      sessionTouchedFiles: ["CLAUDE.md", "AGENTS.md", "src/cli.ts"],
      bypass: false,
    });
    expect(result.decision).toBe("block");
  });

  it("blocks a multi-target preflight when any target is foreign-uncommitted", () => {
    const result = evaluateWorkGuardTargets({
      targetPaths: ["src/own.ts", "src/foreign.ts", "src/clean.ts"],
      uncommittedFiles: ["src/own.ts", "src/foreign.ts"],
      sessionTouchedFiles: ["src/own.ts"],
      bypass: false,
    });
    expect(result.decision).toBe("block");
    expect(result.blocked?.targetPath).toBe("src/foreign.ts");
  });

  it("passes a no-target preflight so hosted callers can dry-run safely", () => {
    const result = evaluateWorkGuardTargets({
      targetPaths: [],
      uncommittedFiles: ["src/foreign.ts"],
      sessionTouchedFiles: [],
      bypass: false,
    });
    expect(result.decision).toBe("pass");
    expect(result.reason).toBe("no-target");
  });
});

describe("U-CXHOOK-007: extractEditTargets (PLAN-L7-139) — Codex apply_patch / Claude file_path 両対応", () => {
  it("Claude Edit/Write/MultiEdit の tool_input.file_path を返す", () => {
    expect(extractEditTargets({ file_path: "src/cli.ts" })).toEqual(["src/cli.ts"]);
  });

  it("tool_input.path (Codex write_file) を返す", () => {
    expect(extractEditTargets({ path: "src/x.ts" })).toEqual(["src/x.ts"]);
  });

  it("apply_patch の patch 本文から全ファイルパスを抽出する (複数ファイル: Update/Add/Delete)", () => {
    // 偽パリティ回帰: file_path を持たない apply_patch でガードが no-op しないことの substance test。
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "@@ def x():",
      "-old",
      "+new",
      "*** Add File: src/b.ts",
      "+hello",
      "*** Delete File: src/c.ts",
      "*** End Patch",
    ].join("\n");
    expect([...extractEditTargets({ input: patch })].sort()).toEqual(
      ["src/a.ts", "src/b.ts", "src/c.ts"].sort(),
    );
  });

  it("apply_patch が command 配列形 ({command:['apply_patch', <patch>]}) でも抽出する", () => {
    const patch = "*** Begin Patch\n*** Update File: src/d.ts\n@@\n+x\n*** End Patch";
    expect(extractEditTargets({ command: ["apply_patch", patch] })).toEqual(["src/d.ts"]);
  });

  it("rename (Update File + Move to) の移動元・移動先を両方とも抽出する", () => {
    const patch =
      "*** Begin Patch\n*** Update File: old/x.ts\n*** Move to: new/x.ts\n*** End Patch";
    expect([...extractEditTargets({ input: patch })].sort()).toEqual(
      ["new/x.ts", "old/x.ts"].sort(),
    );
  });

  it("file_path がある時は content 本文の apply_patch 例文を誤抽出しない (false-block 防止)", () => {
    const docContent = "Example: *** Update File: docs/example.md\n+text";
    expect(extractEditTargets({ file_path: "docs/guide.md", content: docContent })).toEqual([
      "docs/guide.md",
    ]);
  });

  it("file_path も patch も無い入力は空配列 (no-target fail-open)", () => {
    expect(extractEditTargets({ command: "ls -la" })).toEqual([]);
    expect(extractEditTargets(null)).toEqual([]);
    expect(extractEditTargets("just a string")).toEqual([]);
    expect(extractEditTargets(undefined)).toEqual([]);
  });
});

describe("foreign-edit override resolution (PLAN-L7-114 correction)", () => {
  it("bypasses via env UT_TDD_ALLOW_FOREIGN_EDIT=1", () => {
    const r = resolveForeignEditOverride({ env: "1" });
    expect(r.bypass).toBe(true);
    expect(r.source).toBe("env");
  });

  it("bypasses via a marker file with a non-empty reason (agent-accessible)", () => {
    const r = resolveForeignEditOverride({
      markerReason: "completing Codex orphan-impl per review",
    });
    expect(r.bypass).toBe(true);
    expect(r.source).toBe("marker");
    expect(r.reason).toBe("completing Codex orphan-impl per review");
  });

  it("does NOT bypass on an empty/whitespace marker (no silent bypass without a reason)", () => {
    expect(resolveForeignEditOverride({ markerReason: "   \n" }).bypass).toBe(false);
    expect(resolveForeignEditOverride({ markerReason: null }).bypass).toBe(false);
    expect(resolveForeignEditOverride({}).source).toBe("none");
  });

  it("prefers env over marker as the source when both are present", () => {
    const r = resolveForeignEditOverride({ env: "1", markerReason: "marker reason" });
    expect(r.source).toBe("env");
  });
});

describe("work-guard hook marker is one-shot (stale marker は恒久バイパスしない)", () => {
  it("consumes the override marker after one foreign edit; the next identical edit re-blocks", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ut-tdd-workguard-marker-"));
    try {
      // git repo + untracked foreign file = このセッションが触っていない uncommitted ファイル。
      execFileSync("git", ["init"], { cwd, stdio: "ignore" });
      writeFileSync(join(cwd, "foreign.ts"), "export const x = 1;\n");
      const markerPath = join(cwd, ".ut-tdd", "state", "foreign-edit-override");
      mkdirSync(join(cwd, ".ut-tdd", "state"), { recursive: true });
      writeFileSync(markerPath, "completing Codex orphan-impl per review");

      const input = { session_id: "s-test", tool_input: { file_path: "foreign.ts" } };

      // 1回目: marker により foreign 編集を許可 (exit 0) し、marker を消費する。
      const first = runWorkGuardHook(cwd, input);
      expect(first.status).toBe(0);
      expect(existsSync(markerPath)).toBe(false); // one-shot 消費
      // audit 証跡は残す (silent bypass を許さない)。
      const audit = readFileSync(
        join(cwd, ".ut-tdd", "logs", "foreign-edit-overrides.jsonl"),
        "utf8",
      );
      expect(audit).toContain("completing Codex orphan-impl per review");

      // 2回目: marker は消費済み → bypass 無し → 同じ foreign 編集が block される (exit 2)。
      const second = runWorkGuardHook(cwd, input);
      expect(second.status).toBe(2);
    } finally {
      removeTestTree(cwd);
    }
  }, 20_000);
});

// AC-091 (a): provider 標準メモリ (~/.claude/projects/*/memory/, ~/.codex/memories) への書き込みを拒否し、
// `ut-tdd memory add` へ案内する。テストは temp home を注入し、実 home には一切触れない。
describe("AC-091 (a): provider standard memory write is denied (UT-TDD memory is the only route)", () => {
  const home = "/tmp-home/user";
  const claudeMemory = `${home}/.claude/projects/c--dev-UT-TDD-agent-harness/memory/feedback-x.md`;
  const codexMemory = `${home}/.codex/memories/lesson.md`;

  it("blocks a Claude auto-memory file and points to ut-tdd memory add", () => {
    const result = evaluateProviderMemoryWrite({ targetPath: claudeMemory, homeDir: home });
    expect(result.decision).toBe("block");
    expect(result.reason).toBe("provider-standard-memory");
    expect(result.message).toContain("ut-tdd memory add");
  });

  it("blocks a Codex memories file", () => {
    const result = evaluateProviderMemoryWrite({ targetPath: codexMemory, homeDir: home });
    expect(result.decision).toBe("block");
    expect(result.reason).toBe("provider-standard-memory");
    expect(result.message).toContain("ut-tdd memory add");
  });

  it("accepts Windows-style backslash paths for the same provider memory location", () => {
    const winHome = "C:\\Users\\micro";
    const result = evaluateProviderMemoryWrite({
      targetPath: "C:\\Users\\micro\\.claude\\projects\\p1\\memory\\x.md",
      homeDir: winHome,
    });
    expect(result.decision).toBe("block");
  });

  it("passes a project file under .claude/projects that is not a memory directory", () => {
    const result = evaluateProviderMemoryWrite({
      targetPath: `${home}/.claude/projects/p1/settings.json`,
      homeDir: home,
    });
    expect(result.decision).toBe("pass");
    expect(result.reason).toBe("not-provider-memory");
  });

  it("passes a repo-authored .ut-tdd/memory file (the sanctioned destination)", () => {
    const result = evaluateProviderMemoryWrite({
      targetPath: "C:/dev/UT-TDD-agent-harness/.ut-tdd/memory/project-x.md",
      homeDir: home,
    });
    expect(result.decision).toBe("pass");
  });

  it("passes a path that only shares a prefix with the provider memory directory", () => {
    const result = evaluateProviderMemoryWrite({
      targetPath: `${home}/.codex/memories-archive/x.md`,
      homeDir: home,
    });
    expect(result.decision).toBe("pass");
  });

  it("hook denies a provider memory write (exit 2) with the ut-tdd memory add guidance, using a temp home", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ut-tdd-workguard-provmem-"));
    const fakeHome = mkdtempSync(join(tmpdir(), "ut-tdd-fakehome-"));
    try {
      const target = join(fakeHome, ".claude", "projects", "p1", "memory", "feedback-x.md");
      const result = spawnSync("node", [workGuardHook], {
        cwd,
        encoding: "utf8",
        env: { ...process.env, CLAUDE_PROJECT_DIR: cwd, HOME: fakeHome, USERPROFILE: fakeHome },
        input: JSON.stringify({ session_id: "s-provmem", tool_input: { file_path: target } }),
        windowsHide: true,
      });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("ut-tdd memory add");
      expect(existsSync(target)).toBe(false);
    } finally {
      removeTestTree(cwd);
      removeTestTree(fakeHome);
    }
  }, 20_000);
});

// PR #2492 review r1: 相対パス / `..` / 区切り混在 / 大文字小文字差で provider 標準メモリ拒否を迂回できず、
// 導入先の正規経路 (`ut-tdd hook work-guard` = src/cli.ts) でも同じ共有判定が効くこと。
describe("AC-091 (a) r1: provider memory guard resolves against cwd and covers the CLI hook path", () => {
  it("blocks a relative path that climbs to the provider memory dir (win32 semantics)", () => {
    const result = evaluateProviderMemoryWrite({
      targetPath: "../../Users/test/.codex/memories/a.md",
      homeDir: "C:/Users/test",
      cwd: "C:/dev/ut-rv2492r1",
    });
    expect(result.decision).toBe("block");
  });

  it("blocks a `..`-laden absolute path and mixed separators", () => {
    const base = { homeDir: "C:\\Users\\test", cwd: "C:\\dev\\x" };
    expect(
      evaluateProviderMemoryWrite({
        ...base,
        targetPath: "C:/Users/test/work/../.claude/projects/p1/memory/x.md",
      }).decision,
    ).toBe("block");
    expect(
      evaluateProviderMemoryWrite({
        ...base,
        targetPath: "C:\\Users/test\\.claude/projects\\p1/memory\\x.md",
      }).decision,
    ).toBe("block");
  });

  it("blocks a different-case drive/home on win32 semantics", () => {
    const result = evaluateProviderMemoryWrite({
      targetPath: "c:\\users\\TEST\\.CODEX\\Memories\\a.md",
      homeDir: "C:\\Users\\test",
      cwd: "C:\\dev\\x",
    });
    expect(result.decision).toBe("block");
  });

  it("passes a relative path that resolves outside the provider memory dir", () => {
    const result = evaluateProviderMemoryWrite({
      targetPath: "../../Users/test/.codex/memories-archive/a.md",
      homeDir: "C:/Users/test",
      cwd: "C:/dev/ut-rv2492r1",
    });
    expect(result.decision).toBe("pass");
  });

  function runCliHook(cwd: string, fakeHome: string, input: unknown) {
    return spawnSync("node", [join(hookRepoRoot, "src", "cli.ts"), "hook", "work-guard"], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: cwd, HOME: fakeHome, USERPROFILE: fakeHome },
      input: JSON.stringify(input),
      windowsHide: true,
    });
  }

  // CLI は repo root を解決できる cwd (= この worktree) で起動する必要がある。hook 入力 `cwd` で解決基準を渡す。
  it("CLI `hook work-guard` denies an absolute provider memory write (temp home)", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ut-tdd-wgcli-home-"));
    try {
      const target = join(fakeHome, ".claude", "projects", "p1", "memory", "x.md");
      const result = runCliHook(hookRepoRoot, fakeHome, { tool_input: { file_path: target } });
      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toContain("ut-tdd memory add");
    } finally {
      removeTestTree(fakeHome);
    }
  }, 30_000);

  it("CLI `hook work-guard` denies a relative `..` path and a relative apply_patch header (input cwd)", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ut-tdd-wgcli-"));
    const fakeHome = mkdtempSync(join(tmpdir(), "ut-tdd-wgcli-home-"));
    try {
      const rel = relative(cwd, join(fakeHome, ".codex", "memories", "a.md"));
      const viaPath = runCliHook(hookRepoRoot, fakeHome, {
        cwd,
        tool_input: { file_path: rel },
      });
      expect(viaPath.status, viaPath.stderr).toBe(2);
      const viaPatch = runCliHook(hookRepoRoot, fakeHome, {
        cwd,
        tool_input: { input: `*** Begin Patch\n*** Add File: ${rel}\n+x\n*** End Patch\n` },
      });
      expect(viaPatch.status, viaPatch.stderr).toBe(2);
    } finally {
      removeTestTree(cwd);
      removeTestTree(fakeHome);
    }
  }, 60_000);
});
