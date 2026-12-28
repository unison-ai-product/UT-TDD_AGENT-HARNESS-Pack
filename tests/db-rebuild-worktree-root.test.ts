import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalProjectIdentityBytes } from "../src/kernel/project-identity.ts";
import { defaultHarnessDbPath, openHarnessDb } from "../src/state-db/index.ts";
import { gitTextTrimmedDefaultStdio as git } from "./support/git.ts";
import { describe, expect, heavyAfterAll, it } from "./support/hook-bounds.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// Issue #2483: `db rebuild` from a linked worktree must write the worktree's own harness.db and
// must never open the primary checkout's harness.db (a temp fixture only; never the real core DB).
const cliPath = join(process.cwd(), "src", "cli.ts");
const SENTINEL = Buffer.from("SENTINEL-NOT-A-REAL-DB-2483\n", "utf8");
const LEGACY_TOKEN = "LINKED-LEGACY-DBROOT-TOKEN-77ab";

interface Fixture {
  root: string;
  primary: string;
  linked: string;
}
const fixtures: Fixture[] = [];
heavyAfterAll("teardown", () => {
  for (const f of fixtures) removeTestTree(f.root);
});

function memoryEntry(id: string, body: string): string {
  return [
    "---",
    `memory_id: memory:feedback:${id}`,
    "kind: feedback",
    `title: "${id}"`,
    'tags: ["fixture"]',
    "updated_at: 2026-09-16T00:00:00.000Z",
    "---",
    "",
    body,
    "",
  ].join("\n");
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "ut-dbroot-"));
  const primary = join(root, "primary");
  const linked = join(root, "linked");
  mkdirSync(primary, { recursive: true });
  git(primary, ["init", "-q", "-b", "main"]);
  git(primary, ["config", "user.email", "test@example.invalid"]);
  git(primary, ["config", "user.name", "UT-TDD Test"]);
  git(primary, ["config", "core.autocrlf", "false"]);
  git(primary, ["remote", "add", "origin", "git@github.com:example/dbroot.git"]);
  writeFileSync(
    join(primary, "ut-tdd.project.json"),
    canonicalProjectIdentityBytes("example/dbroot"),
  );
  writeFileSync(join(primary, "README.md"), "# fixture\n", "utf8");
  git(primary, ["add", "ut-tdd.project.json", "README.md"]);
  git(primary, ["commit", "-q", "-m", "test: seed project identity"]);
  git(primary, ["worktree", "add", "-q", "-b", "linked", linked]);
  mkdirSync(join(primary, ".ut-tdd", "memory"), { recursive: true });
  writeFileSync(
    join(primary, ".ut-tdd", "memory", "feedback-canonical.md"),
    memoryEntry("canonical", "canonical body"),
  );
  mkdirSync(join(linked, ".ut-tdd", "memory"), { recursive: true });
  writeFileSync(
    join(linked, ".ut-tdd", "memory", "feedback-linked-legacy.md"),
    memoryEntry("linked-legacy", LEGACY_TOKEN),
  );
  const fixture = { root, primary, linked };
  fixtures.push(fixture);
  return fixture;
}

function runCli(cwd: string, args: readonly string[]) {
  const r = spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, UT_TDD_DISABLE_HOOKS: "1" },
  });
  return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", status: r.status ?? -1 };
}

describe("db rebuild writes the executing worktree's own harness.db (#2483)", () => {
  it("CANDIDATE-U-DBROOT-001 / 002: a linked worktree rebuild leaves the primary harness.db untouched and reports the worktree path", () => {
    const f = createFixture();
    const primaryDb = defaultHarnessDbPath(f.primary);
    writeFileSync(primaryDb, SENTINEL);
    const result = runCli(f.linked, ["db", "rebuild", "--json"]);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(primaryDb).equals(SENTINEL)).toBe(true);
    expect(existsSync(`${primaryDb}-journal`)).toBe(false);
    expect(existsSync(`${primaryDb}-wal`)).toBe(false);
    expect(existsSync(defaultHarnessDbPath(f.linked))).toBe(true);
    const json = JSON.parse(result.stdout) as { path: string };
    expect(json.path.replaceAll("\\", "/")).toContain("/linked/");
    expect(json.path.replaceAll("\\", "/")).not.toContain("/primary/");
  });

  it("CANDIDATE-U-DBROOT-003: the worktree DB projects the canonical memory corpus only", () => {
    const f = createFixture();
    const result = runCli(f.linked, ["db", "rebuild", "--json"]);
    expect(result.status, result.stderr).toBe(0);
    const db = openHarnessDb(defaultHarnessDbPath(f.linked), { repoRoot: f.linked });
    try {
      const rows = db.prepare("SELECT memory_id, body FROM memory_entries").all() as Array<
        Record<string, unknown>
      >;
      expect(rows.map((r) => r.memory_id)).toEqual(["memory:feedback:canonical"]);
      expect(JSON.stringify(rows)).not.toContain(LEGACY_TOKEN);
    } finally {
      db.close();
    }
  });

  it("CANDIDATE-U-DBROOT-004: the primary cwd still writes the primary harness.db only", () => {
    const f = createFixture();
    const result = runCli(f.primary, ["db", "rebuild", "--json"]);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(defaultHarnessDbPath(f.primary))).toBe(true);
    expect(existsSync(defaultHarnessDbPath(f.linked))).toBe(false);
  });

  it("CANDIDATE-U-DBROOT-005: a linked worktree with drifted identity is refused and creates no harness.db", () => {
    const f = createFixture();
    writeFileSync(
      join(f.linked, "ut-tdd.project.json"),
      canonicalProjectIdentityBytes("example/other"),
    );
    git(f.linked, ["add", "ut-tdd.project.json"]);
    git(f.linked, ["commit", "-q", "-m", "test: drift identity"]);
    const result = runCli(f.linked, ["db", "rebuild", "--json"]);
    expect(result.status).toBe(1);
    expect(existsSync(defaultHarnessDbPath(f.linked))).toBe(false);
    expect(existsSync(defaultHarnessDbPath(f.primary))).toBe(false);
  });

  it("CANDIDATE-U-DBROOT-006: non-memory inputs come from the executing worktree, not the canonical root", () => {
    const f = createFixture();
    const probe = (root: string, name: string) => {
      const dir = join(root, "docs", "governance");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, name), `# ${name}\n`, "utf8");
    };
    probe(f.primary, "dbroot-primary-only.md");
    probe(f.linked, "dbroot-linked-only.md");
    const result = runCli(f.linked, ["db", "rebuild", "--json"]);
    expect(result.status, result.stderr).toBe(0);
    const db = openHarnessDb(defaultHarnessDbPath(f.linked), { repoRoot: f.linked });
    try {
      const paths = (
        db.prepare("SELECT path FROM graph_nodes").all() as Array<Record<string, unknown>>
      ).map((r) => String(r.path));
      expect(paths.some((p) => p.endsWith("dbroot-linked-only.md"))).toBe(true);
      expect(paths.some((p) => p.endsWith("dbroot-primary-only.md"))).toBe(false);
    } finally {
      db.close();
    }
  });
});
