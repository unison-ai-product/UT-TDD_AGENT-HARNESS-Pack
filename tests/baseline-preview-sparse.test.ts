import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BASELINE_GATES } from "../src/feedback/baseline-conflict.ts";
import {
  type PreviewGate,
  previewSparsePatterns,
  recomputeBaselinePreview,
} from "../src/feedback/baseline-preview.ts";
import { CODE_SIZE_BASELINE_PATH } from "../src/lint/code-size.ts";
import { CODE_SIZE_SOURCE_ROOTS, checkCodeSize } from "../src/lint/code-size-inputs.ts";
import { V_MODEL_ROOT_CANDIDATES } from "../src/shared/design-root.ts";

// CANDIDATE-U-RVMG-2373: baseline preview は gate が読む path だけを sparse 展開する (Issue #1559 / #2373)。

let sandbox = "";
let work = "";
let mainSha = "";
let headSha = "";

function git(...args: string[]): string {
  return execFileSync("git", ["-C", work, ...args], { encoding: "utf8", windowsHide: true }).trim();
}

function write(path: string, text: string): void {
  mkdirSync(dirname(join(work, path)), { recursive: true });
  writeFileSync(join(work, path), text, "utf8");
}

function commit(message: string): string {
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
}

function previewDirs(): string[] {
  return readdirSync(dirname(work)).filter((name) => name.startsWith("ut-tdd-baseline-preview-"));
}

beforeEach(() => {
  sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "ut-sparse-preview-")));
  work = join(sandbox, "work");
  mkdirSync(work);
  git("init", "-q", "-b", "main");
  git("config", "core.autocrlf", "false");
  write("a/x.txt", "x0\n");
  write("b/y.txt", "y0\n");
  write("c/z.txt", "z0\n");
  const base = commit("base");
  write("a/x.txt", "x-main\n");
  mainSha = commit("main side");
  git("checkout", "-q", "-b", "topic", base);
  write("c/z.txt", "z-head\n");
  headSha = commit("head side");
  git("update-ref", "refs/remotes/origin/main", mainSha);
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

function observe(
  name: string,
  paths: readonly string[],
  sparsePaths: readonly string[] | undefined,
  seen: Record<string, unknown>,
): PreviewGate {
  return {
    name,
    sparsePaths,
    check: (root) => {
      for (const path of paths) {
        seen[path] = existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : null;
      }
      return { ok: true, findings: [] };
    },
  };
}

describe("baseline preview の sparse 展開", () => {
  it("宣言した path だけを合成 tree の内容で展開し、後始末で残さない", () => {
    const seen: Record<string, unknown> = {};
    const gate = observe("g", ["a/x.txt", "b/y.txt", "c/z.txt"], ["a/", "c/"], seen);
    const result = recomputeBaselinePreview({
      repoRoot: work,
      pr: 1,
      mainSha,
      headSha,
      gates: [gate],
    });
    expect(result.reason).toBeNull();
    expect(seen).toEqual({ "a/x.txt": "x-main\n", "b/y.txt": null, "c/z.txt": "z-head\n" });
    expect(result.preview?.cleanup).toBeUndefined();
    expect(previewDirs()).toEqual([]);
    expect(git("worktree", "list", "--porcelain")).not.toContain("ut-tdd-baseline-preview-");
  });

  it("宣言外の path を読む gate は、読めない入力として fail-close する (黙って通さない)", () => {
    const outside: PreviewGate = {
      name: "reader",
      sparsePaths: ["a/"],
      check: (root) => {
        const present = existsSync(join(root, "b/y.txt"));
        return {
          ok: present,
          findings: present
            ? []
            : [{ path: "b/y.txt", kind: "input-unreadable", reason: "absent" }],
        };
      },
    };
    const result = recomputeBaselinePreview({
      repoRoot: work,
      pr: 2,
      mainSha,
      headSha,
      gates: [outside],
    });
    expect(result.reason).toBe("baseline_conflict_recomputed:reader=input-unreadable");
    expect(previewDirs()).toEqual([]);
  });

  it("sparsePaths を宣言しない gate が 1 つでもあれば全展開に倒す", () => {
    const seen: Record<string, unknown> = {};
    const gates = [observe("s", [], ["a/"], {}), observe("full", ["b/y.txt"], undefined, seen)];
    expect(previewSparsePatterns(gates)).toBeNull();
    recomputeBaselinePreview({ repoRoot: work, pr: 3, mainSha, headSha, gates });
    expect(seen["b/y.txt"]).toBe("y0\n");
  });

  it("sparse パターンは gate の和集合で、危険な path は拒否する", () => {
    const g = (sparsePaths: string[]): PreviewGate => observe("g", [], sparsePaths, {});
    expect(previewSparsePatterns([g(["b/", "a/"]), g(["a/", "f.json"])])).toEqual([
      "/a/",
      "/b/",
      "/f.json",
    ]);
    for (const bad of ["", "/abs", "a/*", "a b/", "!a/", "a\\b"]) {
      expect(() => previewSparsePatterns([g([bad])]), bad).toThrow("preview_sparse_path_invalid");
    }
  });

  it("本番 gate の sparsePaths は gate が走査する root と baseline を全て含む", () => {
    const covered = (gate: string): string[] => [
      ...(BASELINE_GATES.find((g) => g.name === gate)?.sparsePaths ?? []),
    ];
    const codeSize = covered("code-size");
    for (const root of CODE_SIZE_SOURCE_ROOTS) expect(codeSize).toContain(`${root}/`);
    expect(codeSize).toContain(CODE_SIZE_BASELINE_PATH);
    const docSplit = covered("doc-split");
    for (const root of V_MODEL_ROOT_CANDIDATES) expect(docSplit).toContain(`${root}/`);
    expect(docSplit).toContain("dev/docs/governance/doc-split-baseline.json");
    for (const gate of BASELINE_GATES) expect(gate.sparsePaths.length).toBeGreaterThan(0);
  });

  it("code-size gate の判定は sparse でも全展開と同じ finding になる", () => {
    write(
      "src/big.ts",
      `${Array.from({ length: 700 }, (_, i) => `export const v${i} = ${i};`).join("\n")}\n`,
    );
    write("docs/other/readme.md", "# other\n");
    write(CODE_SIZE_BASELINE_PATH, "{}\n");
    headSha = commit("over limit");
    const run = (sparsePaths: readonly string[] | undefined) => {
      const seen: unknown[] = [];
      const gate: PreviewGate = {
        name: "code-size",
        sparsePaths,
        check: (root) => {
          const checked = checkCodeSize(root);
          seen.push(checked.findings);
          return checked;
        },
      };
      const result = recomputeBaselinePreview({
        repoRoot: work,
        pr: 5,
        mainSha,
        headSha,
        gates: [gate],
      });
      return { reason: result.reason, seen };
    };
    const full = run(undefined);
    const sparse = run(BASELINE_GATES.find((g) => g.name === "code-size")?.sparsePaths);
    expect(sparse).toEqual(full);
    expect(full.reason).toMatch(/^baseline_conflict_recomputed:code-size=/);
  });
});
