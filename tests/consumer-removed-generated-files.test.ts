import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { nodeSetupDeps, runSetup } from "../src/setup/index.ts";
import { heavyAfterEach } from "./support/hook-bounds.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const ISSUE_TEMPLATES = join(".github", "ISSUE_TEMPLATE");
const TEAMS = { tl: "@org/tl", qa: "@org/qa", po: "@org/po" };
const roots: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function configure(root: string): void {
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "UT-TDD test");
  git(root, "config", "core.autocrlf", "false");
}

function commitAll(root: string, message: string): void {
  // .ut-tdd/ (runtime と状態) は setup が書く .gitignore が外す。
  git(root, "add", "-A");
  git(root, "commit", "-qm", message);
}

function setup(root: string, phase: "0-A" | "0-B" = "0-A") {
  return runSetup(
    { phase, dryRun: false, applyBranchProtection: false, teams: TEAMS },
    {
      ...nodeSetupDeps(root),
      gh: () => ({ ok: false, stdout: "" }),
      isInteractive: false,
      initializeHarnessDb: undefined,
    },
  );
}

function repository(): string {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-removed-files-"));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  configure(root);
  git(root, "remote", "add", "origin", "https://github.com/example/probe.git");
  return root;
}

/** 生成 CI と同じく、新しい checkout で setup を流して差分を見る。 */
function setupInFreshClone(source: string, phase?: "0-A" | "0-B") {
  const parent = mkdtempSync(join(tmpdir(), "ut-tdd-removed-clone-"));
  roots.push(parent);
  const clone = join(parent, "clone");
  execFileSync("git", ["-c", "core.autocrlf=false", "clone", "-q", source, clone]);
  configure(clone);
  git(clone, "remote", "set-url", "origin", "https://github.com/example/probe.git");
  const result = setup(clone, phase);
  const status = git(clone, "status", "--porcelain", "--", ".", ":(exclude).ut-tdd");
  return { clone, result, status };
}

heavyAfterEach("teardown", () => {
  for (const root of roots.splice(0)) removeTestTree(root);
});

describe("CANDIDATE-U-CICONS-019: setup respects generated files the consumer removed", () => {
  it("(a) stays clean after the consumer deletes optional files and commits", () => {
    const root = repository();
    setup(root);
    commitAll(root, "chore: add harness");
    rmSync(join(root, ISSUE_TEMPLATES), { recursive: true });
    commitAll(root, "chore: remove issue templates");

    const { clone, result, status } = setupInFreshClone(root);
    expect(status).toBe("");
    expect(existsSync(join(clone, ISSUE_TEMPLATES))).toBe(false);
    expect(result.notices?.join("\n")).toContain(join(ISSUE_TEMPLATES, "recovery.md"));
  });

  it("(b) stays clean when the optional files were never committed", () => {
    const root = repository();
    setup(root);
    rmSync(join(root, ISSUE_TEMPLATES), { recursive: true });
    commitAll(root, "chore: add harness without issue templates");

    expect(setupInFreshClone(root).status).toBe("");
  });

  it("(c) still reports a removed file that the harness needs", () => {
    const root = repository();
    setup(root);
    rmSync(join(root, ".codex", "hooks.json"));
    commitAll(root, "chore: add harness without codex hooks");

    const { clone, status } = setupInFreshClone(root);
    expect(existsSync(join(clone, ".codex", "hooks.json"))).toBe(true);
    expect(status).toContain(".codex/hooks.json");
  });

  it("(d) writes every file when only the project identity is committed", () => {
    const root = repository();
    setup(root);
    git(root, "add", "ut-tdd.project.json");
    git(root, "commit", "-qm", "chore: bind identity");

    const { clone } = setupInFreshClone(root);
    expect(existsSync(join(clone, ISSUE_TEMPLATES, "recovery.md"))).toBe(true);
  });

  it("(e) still adds the team files to an installed repository", () => {
    const root = repository();
    setup(root);
    commitAll(root, "chore: add harness");

    const { clone } = setupInFreshClone(root, "0-B");
    expect(existsSync(join(clone, ".github", "CODEOWNERS"))).toBe(true);
  });
});
