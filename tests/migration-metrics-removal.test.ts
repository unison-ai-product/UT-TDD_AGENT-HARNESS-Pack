import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createGhMetricsPort } from "../src/github/migration-metrics-port.ts";
import { computeRemoval } from "../src/github/migration-metrics-removal.ts";
import type { PrRemovalInput } from "../src/github/migration-metrics-types.ts";
import { pr } from "./support/migration-metrics-fixture.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true });

function put(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

const L6 = "docs/design/x/L6-function-design";
const body = Array.from({ length: 12 }, (_, i) => `line ${i} of a long enough document`).join("\n");

/** 一時 git repo に 2 commit を作り、本物の `git diff -M --name-status` から入力を作る。 */
async function realDiff(): Promise<PrRemovalInput> {
  const root = mkdtempSync(join(tmpdir(), "migmet-"));
  dirs.push(root);
  git(root, "init", "-q");
  git(root, "config", "user.email", "t@example.invalid");
  git(root, "config", "user.name", "t");
  git(root, "config", "commit.gpgsign", "false");
  put(root, {
    [`${L6}/old.md`]: `${body}\nold\n`,
    [`${L6}/a.md`]: `${body}\nrename me\n`,
    "src/doctor/g1.ts": 'full("x-check", a);\nfull("y-check", b);\nfull("keep", c);\n',
    "src/cli.ts": 'p.command("w");\np.command("keep");\n',
    "src/cli/h.ts": 'p.command("v");\n',
    "src/cli/odd.ts": "p.command(name); // a\n",
  });
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  git(root, "rm", "-q", `${L6}/old.md`);
  git(root, "mv", `${L6}/a.md`, `${L6}/b.md`);
  put(root, {
    "src/doctor/g1.ts": 'full("keep", c);\n',
    "src/doctor/g2.ts": 'full("x-check", a);\n',
    "src/cli.ts": 'p.command("keep");\n',
    "src/cli/h.ts": "// nothing\n",
    "src/cli/new.ts": 'p.command("z");\n',
    "src/cli/odd.ts": "p.command(name); // b\n",
  });
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "change");
  const head = git(root, "rev-parse", "HEAD").trim();
  const port = createGhMetricsPort(root);
  const entries = await port.diff(head);
  const before: Record<string, string> = {};
  const after: Record<string, string> = {};
  for (const e of entries) {
    const old = await port.show(`${head}^1`, e.oldPath ?? e.path);
    if (old !== null && e.status !== "A") before[e.oldPath ?? e.path] = old;
    const now = await port.show(head, e.path);
    if (now !== null && e.status !== "D") after[e.path] = now;
  }
  return { entries, before, after };
}

describe("CANDIDATE-U-MIGMET-007 撤去数と移設", () => {
  it("skill rate metrics CLI is retired while migration metrics remain", () => {
    const retired = spawnSync("node", ["src/cli.ts", "metrics", "skill", "--json"], {
      cwd: process.cwd(),
      encoding: "utf8",
      windowsHide: true,
    });
    expect(retired.status).not.toBe(0);
    expect(retired.stderr).toContain("unknown command 'skill'");
    expect(retired.stdout).toBe("");

    const migration = spawnSync("node", ["src/cli.ts", "metrics", "migration", "--help"], {
      cwd: process.cwd(),
      encoding: "utf8",
      windowsHide: true,
    });
    expect(migration.status).toBe(0);
    expect(migration.stdout).toContain("measure removal / rework / lead time");
  });

  it("一時 repo の実 diff から、撤去 4・追加 1・移設 1、R と抽出 0 件は数えない", async () => {
    const report = computeRemoval([pr(1, { removal: await realDiff() })]);
    expect(report.removed).toEqual({ design_topic: 1, doctor_check: 1, cli_command: 2 });
    expect(report.added).toEqual({ design_topic: 0, doctor_check: 0, cli_command: 1 });
    expect(report.moved).toBe(1);
    expect(report.extract_empty).toEqual(["src/cli/odd.ts"]);
    expect(report.meets_freeze_condition).toBe(true);
  });

  it("src/cli.ts だけ、または src/cli/ だけを見ると removed が 3 になる (両方を見る)", async () => {
    const input = await realDiff();
    const only = (keep: (p: string) => boolean): PrRemovalInput => ({
      ...input,
      entries: input.entries.filter((e) => keep(e.path)),
    });
    const noRoot = computeRemoval([pr(1, { removal: only((p) => p !== "src/cli.ts") })]);
    const noDir = computeRemoval([pr(1, { removal: only((p) => !p.startsWith("src/cli/")) })]);
    const sum = (r: typeof noRoot) => Object.values(r.removed).reduce((a, b) => a + b, 0);
    expect([sum(noRoot), sum(noDir)]).toEqual([3, 3]);
  });

  it("追加 0 件なら常に true、撤去 0 かつ追加 1 なら false", () => {
    const none = computeRemoval([pr(1)]);
    expect(none.meets_freeze_condition).toBe(true);
    const added: PrRemovalInput = {
      entries: [{ status: "A", path: "src/cli/n.ts" }],
      before: {},
      after: { "src/cli/n.ts": 'p.command("n");' },
    };
    expect(computeRemoval([pr(1, { removal: added })]).meets_freeze_condition).toBe(false);
  });

  it("同じ窓の別 PR で別 path に現れた同名 check も移設として純減から外す", () => {
    const del: PrRemovalInput = {
      entries: [{ status: "M", path: "src/doctor/a.ts" }],
      before: { "src/doctor/a.ts": 'full("x-check", a);' },
      after: { "src/doctor/a.ts": "// moved" },
    };
    const add: PrRemovalInput = {
      entries: [{ status: "A", path: "src/doctor/b.ts" }],
      before: {},
      after: { "src/doctor/b.ts": 'full("x-check", a);' },
    };
    const r = computeRemoval([pr(1, { removal: del }), pr(2, { removal: add })]);
    expect([r.moved, r.removed.doctor_check, r.added.doctor_check]).toEqual([1, 0, 0]);
  });

  const check = (status: "A" | "D" | "R", path: string, oldPath?: string) =>
    computeRemoval([
      pr(1, {
        removal: {
          entries: [{ status, path, ...(oldPath ? { oldPath } : {}) }],
          before: {},
          after: {},
        },
      }),
    ]);

  it("counts L6/L7 adds independently; a single add fails the freeze condition", () => {
    for (const path of [
      "dev/docs/design/harness/L6-function-design/new.md",
      "dev/docs/test-design/harness/L7-unit/L7-new.md",
    ]) {
      const r = check("A", path);
      expect(r.added.design_topic).toBe(1);
      expect(r.removed.design_topic).toBe(0);
      expect(r.meets_freeze_condition).toBe(false);
    }
  });

  it("counts L6/L7 deletes independently and preserves rename exclusion", () => {
    for (const path of [
      "dev/docs/design/harness/L6-function-design/old.md",
      "dev/docs/test-design/harness/L7-unit/L7-old.md",
    ]) {
      const deleted = check("D", path);
      expect(deleted.removed.design_topic).toBe(1);
      expect(deleted.meets_freeze_condition).toBe(true);
      const renamed = check(
        "R",
        path,
        path.includes("L7-")
          ? "docs/test-design/harness/L7-old.md"
          : "docs/design/harness/L6-function-design/old.md",
      );
      expect(renamed.added.design_topic).toBe(0);
      expect(renamed.removed.design_topic).toBe(0);
      expect(renamed.meets_freeze_condition).toBe(true);
    }
  });
});
