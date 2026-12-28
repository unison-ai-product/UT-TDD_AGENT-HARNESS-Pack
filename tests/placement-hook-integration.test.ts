import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runPlacementGuard } from "../src/placement/placement-hook.ts";
import {
  createGitIgnoreCheck,
  resolvePlacementRegistry,
} from "../src/placement/placement-registry.ts";
import type { PlacementRegistryPort } from "../src/placement/placement-registry-port.ts";
import { repoRootFrom } from "./support/repo-layout.ts";
import { removeTestTree } from "./support/temp-tree.ts";

/* CANDIDATE-U-PLACEGUARD-006 / 007 の hook 統合 (L7 §2)。判定 I/O は runPlacementGuard を registry 注入つきで呼ぶ。 */
// 実行 fixture の hook を使う (test file の位置から辿る。live root は読まない)。
const TEST_PATH = "dev/tests/placement-hook-integration.test.ts";
const workGuardHook = () =>
  join(repoRootFrom(expect.getState().testPath, TEST_PATH), ".claude", "hooks", "work-guard.ts");

const registry: PlacementRegistryPort = {
  classify(path) {
    if (path.startsWith("misc/"))
      return { status: "unplaced", suggestedPaths: [`dev/${path.slice(5)}`] };
    return { status: "placed", suggestedPaths: [] };
  },
};
const broken: PlacementRegistryPort = {
  classify() {
    throw new Error("broken");
  },
};

function tempRepo(): string {
  const cwd = mkdtempSync(join(tmpdir(), "ut-tdd-placement-hook-"));
  mkdirSync(join(cwd, ".ut-tdd", "state"), { recursive: true });
  return cwd;
}

const call = (repoRoot: string, reg: PlacementRegistryPort | undefined, target: string) =>
  runPlacementGuard({ repoRoot, targets: [target], sessionId: "s-place", registry: reg });

describe("placement guard hook integration (a)", () => {
  it("CANDIDATE-U-PLACEGUARD-006: deny exits 2; override consumes the marker once and audits", () => {
    const cwd = tempRepo();
    try {
      const marker = join(cwd, ".ut-tdd", "state", "placement-override");
      const audit = join(cwd, ".ut-tdd", "logs", "placement-overrides.jsonl");

      const denied = call(cwd, registry, "misc/loose.txt");
      expect(denied.exitCode).toBe(2);
      expect(denied.message).toContain("misc/loose.txt");
      expect(denied.message).toContain("dev/loose.txt");

      for (const blank of ["", " \n\t "]) {
        writeFileSync(marker, blank);
        expect(call(cwd, registry, "misc/loose.txt").exitCode).toBe(2);
        expect(existsSync(marker)).toBe(true);
        expect(existsSync(audit)).toBe(false);
      }

      writeFileSync(marker, "hotfix の一時置き");
      expect(call(cwd, registry, "misc/loose.txt").exitCode).toBe(0);
      expect(existsSync(marker)).toBe(false);
      const line = readFileSync(audit, "utf8");
      expect(line).toContain("misc/loose.txt");
      expect(line).toContain("hotfix の一時置き");

      expect(call(cwd, registry, "misc/loose.txt").exitCode).toBe(2);
    } finally {
      removeTestTree(cwd);
    }
  });

  it("CANDIDATE-U-PLACEGUARD-007: registry failure/absence, placed and existing files exit 0", () => {
    const cwd = tempRepo();
    try {
      expect(call(cwd, broken, "misc/loose.txt").exitCode).toBe(0);
      expect(call(cwd, undefined, "misc/loose.txt").exitCode).toBe(0);
      expect(call(cwd, registry, "docs/new.md").exitCode).toBe(0);
      mkdirSync(join(cwd, "misc"), { recursive: true });
      writeFileSync(join(cwd, "misc", "old.txt"), "x");
      expect(call(cwd, registry, "misc/old.txt").exitCode).toBe(0);
    } finally {
      removeTestTree(cwd);
    }
  });

  it("CANDIDATE-U-PLACEGUARD-007: the real hook denies an unplaced governed path (exit 2) and passes others", () => {
    const cwd = tempRepo();
    try {
      execFileSync("git", ["init"], { cwd, stdio: "ignore" });
      const run = (file: string) =>
        spawnSync("node", [workGuardHook()], {
          cwd,
          encoding: "utf8",
          env: { ...process.env, CLAUDE_PROJECT_DIR: cwd },
          input: JSON.stringify({ session_id: "s", tool_input: { file_path: file } }),
          windowsHide: true,
        });
      // 動かした移動元 (旧 path の参照を残さないよう分割して組み立てる)。
      const denied = run(["docs", "governance", "x.md"].join("/"));
      expect({ status: denied.status, stderr: denied.stderr }).toMatchObject({ status: 2 });
      expect(denied.stderr).toContain("dev/docs/governance/x.md");
      // 未知の directory は候補なしで止まる。
      expect(run("docs/scratch-notes/x.md").status).toBe(2);
      expect(run("dev/scratch-notes/x.md").status).toBe(2);
      expect(run("dev/docs/governance/x.md").status).toBe(0);
      expect(run("misc/loose.txt").status).toBe(0);
      expect(run("src/cli.ts").status).toBe(0);
    } finally {
      removeTestTree(cwd);
    }
  }, 60_000);

  it("CANDIDATE-U-PLACEGUARD-006: dot segment・混在区切り・絶対 path は実際の書き込み先へ解決してから判定する", () => {
    const cwd = tempRepo();
    try {
      const reg = resolvePlacementRegistry();
      const bypass = [
        "src/schema/../../docs/scratch-notes/x.md",
        "docs\\scratch-notes\\x.md",
        "./docs/scratch-notes/x.md",
        "docs/./scratch-notes//x.md",
        join(cwd, "docs", "scratch-notes", "x.md"),
        join(cwd, "src", "schema", "..", "..", "docs", "scratch-notes", "x.md"),
      ];
      for (const target of bypass) {
        const r = call(cwd, reg, target);
        expect({ target, exitCode: r.exitCode }).toEqual({ target, exitCode: 2 });
        expect(r.message).toContain("docs/scratch-notes/x.md");
      }
      expect(call(cwd, reg, "docs/design/../reference/x.md").exitCode).toBe(0);
      expect(call(cwd, reg, "../outside/x.md").exitCode).toBe(0);
    } finally {
      removeTestTree(cwd);
    }
  });

  it("CANDIDATE-U-PLACEGUARD-006: ignore 対象は hook の git adapter で outside-governed になり通る", () => {
    const cwd = tempRepo();
    try {
      execFileSync("git", ["init", "-q"], { cwd });
      writeFileSync(join(cwd, ".gitignore"), "*.key\n");
      const reg = resolvePlacementRegistry(createGitIgnoreCheck(cwd));
      expect(call(cwd, reg, "docs/new.key").exitCode).toBe(0);
      expect(call(cwd, reg, "docs/new-notes/x.md").exitCode).toBe(2);
      expect(createGitIgnoreCheck(cwd)("docs/new.key")).toBe(true);
      expect(createGitIgnoreCheck(cwd)("docs/new.md")).toBe(false);
      // 実 hook も ignore 対象は通す。
      const hook = spawnSync("node", [workGuardHook()], {
        cwd,
        encoding: "utf8",
        env: { ...process.env, CLAUDE_PROJECT_DIR: cwd },
        input: JSON.stringify({ session_id: "s", tool_input: { file_path: "docs/new.key" } }),
        windowsHide: true,
      });
      expect(hook.status).toBe(0);
    } finally {
      removeTestTree(cwd);
    }
  }, 60_000);
});
