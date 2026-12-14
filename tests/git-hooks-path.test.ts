import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkGitHooksPath } from "../src/doctor/runtime-surface.ts";
import {
  ensureTrackedHooksPath,
  isHarnessSourceCheckout,
  pointsAtTrackedHooks,
  readCoreHooksPath,
  TRACKED_HOOKS_PATH,
} from "../src/git/hooks-path.ts";

function withTempRepo(run: (root: string) => void, withHooksDir = true): void {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-hooks-path-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: root });
    if (withHooksDir) mkdirSync(join(root, "scripts", "git-hooks"), { recursive: true });
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("CANDIDATE-U-AUTOFIX-029 pointsAtTrackedHooks / checkGitHooksPath (FR-084 の hooksPath 検査)", () => {
  it("scripts/git-hooks を指す設定 (相対・./ 付き・区切り違い・同じ場所の絶対 path) を受理する", () => {
    withTempRepo((root) => {
      for (const value of [
        "scripts/git-hooks",
        "./scripts/git-hooks/",
        "scripts\\git-hooks",
        join(root, "scripts", "git-hooks"),
      ]) {
        expect(pointsAtTrackedHooks(value, root), value).toBe(true);
        expect(checkGitHooksPath(root, () => value).messages[0]).toContain("git-hooks-path - OK");
      }
    });
  });

  it("未設定・別 path・似た名前の path は advisory にする (ok は true のまま、CI を落とさない)", () => {
    withTempRepo((root) => {
      for (const value of [
        null,
        ".git/hooks",
        "scripts/git-hooks-old",
        "other/scripts/git-hooks",
      ]) {
        expect(pointsAtTrackedHooks(value, root), String(value)).toBe(false);
        const result = checkGitHooksPath(root, () => value);
        expect(result.ok).toBe(true);
        expect(result.messages[0]).toContain("git-hooks-path - advisory");
      }
    });
  });

  it("scripts/git-hooks が無い repo (consumer) は対象外で advisory を出さない", () => {
    withTempRepo((root) => {
      const result = checkGitHooksPath(root, () => null);
      expect(result.ok).toBe(true);
      expect(result.messages[0]).toContain("対象外");
    }, false);
  });
});

function trackHook(root: string): void {
  writeFileSync(join(root, "scripts", "git-hooks", "pre-push"), "#!/usr/bin/env bash\n");
  spawnSync("git", ["add", "scripts/git-hooks/pre-push"], { cwd: root });
}

function setLocal(root: string, value: string): void {
  spawnSync("git", ["config", "--local", "core.hooksPath", value], { cwd: root });
}

describe("CANDIDATE-U-AUTOFIX-030 ensureTrackedHooksPath (setup は信頼済みの harness checkout で未設定のときだけ書く)", () => {
  it("tracked の hook directory を持つ repo で未設定なら local config に書き、2 回目は already", () => {
    withTempRepo((root) => {
      trackHook(root);
      expect(readCoreHooksPath(root)).toBeNull();
      expect(ensureTrackedHooksPath(root, { explicit: true }).status).toBe("set");
      expect(readCoreHooksPath(root)).toBe(TRACKED_HOOKS_PATH);
      expect(ensureTrackedHooksPath(root, { explicit: true }).status).toBe("already");
    });
  });

  it("(a) hook directory が無い、(b) 通常ファイル、(c) 未追跡 directory の repo には何も書かない", () => {
    withTempRepo((root) => {
      expect(ensureTrackedHooksPath(root, { explicit: true }).status).toBe("skipped");
      expect(readCoreHooksPath(root)).toBeNull();
    }, false);
    withTempRepo((root) => {
      rmSync(join(root, "scripts", "git-hooks"), { recursive: true });
      writeFileSync(join(root, "scripts", "git-hooks"), "not a directory\n");
      spawnSync("git", ["add", "scripts/git-hooks"], { cwd: root });
      expect(ensureTrackedHooksPath(root, { explicit: true }).status).toBe("skipped");
      expect(readCoreHooksPath(root)).toBeNull();
    });
    withTempRepo((root) => {
      writeFileSync(join(root, "scripts", "git-hooks", "pre-push"), "#!/usr/bin/env bash\n");
      const result = ensureTrackedHooksPath(root, { explicit: true });
      expect(result.status).toBe("skipped");
      expect(result.reason).toContain("追跡されていません");
      expect(readCoreHooksPath(root)).toBeNull();
    });
  });

  it("(d) 入れ子 root (親 repo の中の directory) では親 repo の設定を書き換えない", () => {
    withTempRepo((parent) => {
      const nested = join(parent, "pkg");
      mkdirSync(join(nested, "scripts", "git-hooks"), { recursive: true });
      writeFileSync(join(nested, "scripts", "git-hooks", "pre-push"), "#!/usr/bin/env bash\n");
      spawnSync("git", ["add", "pkg/scripts/git-hooks/pre-push"], { cwd: parent });
      // nested 側で追跡されている pre-push を装うため、親から見た path は pkg/ 付きになる。
      const result = ensureTrackedHooksPath(nested, { explicit: true });
      expect(result.status).toBe("skipped");
      expect(readCoreHooksPath(parent)).toBeNull();
    });
  });

  it("(e) 既存の異なる core.hooksPath は上書きせず、理由付きで見送る", () => {
    withTempRepo((root) => {
      trackHook(root);
      setLocal(root, ".githooks");
      const result = ensureTrackedHooksPath(root, { explicit: true });
      expect(result.status).toBe("skipped");
      expect(result.reason).toContain(".githooks");
      expect(readCoreHooksPath(root)).toBe(".githooks");
    });
  });

  it("(h) 一般の repo が scripts/git-hooks を追跡していても、印もフラグも無ければ config は不変", () => {
    withTempRepo((root) => {
      trackHook(root);
      const result = ensureTrackedHooksPath(root);
      expect(result.status).toBe("skipped");
      expect(result.reason).toContain("--enable-git-hooks");
      expect(readCoreHooksPath(root)).toBeNull();
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "other", utTdd: {} }));
      expect(ensureTrackedHooksPath(root).status).toBe("skipped");
      expect(readCoreHooksPath(root)).toBeNull();
    });
  });

  it("(i) harness source の印 (utTdd.artifactProfile=source) があれば明示フラグ無しで設定する", () => {
    withTempRepo((root) => {
      trackHook(root);
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ name: "ut-tdd", utTdd: { artifactProfile: "source" } }),
      );
      expect(isHarnessSourceCheckout(root)).toBe(true);
      expect(ensureTrackedHooksPath(root).status).toBe("set");
      expect(readCoreHooksPath(root)).toBe(TRACKED_HOOKS_PATH);
    });
  });
});
