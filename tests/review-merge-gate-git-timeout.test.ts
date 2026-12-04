import { execFileSync as realExecFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGhPrMergePorts } from "../src/feedback/review-merge-github.ts";
import { CODE_SIZE_BASELINE_PATH } from "../src/lint/code-size.ts";
import {
  buildFixture,
  cleanFixture,
  type Fixture,
  runMerge,
  separatedFile,
  TARGET,
} from "./fixtures/baseline-recompute-fixture.ts";
import { heavyAfterAll, heavyBeforeAll } from "./support/hook-bounds.ts";

// U-RVMG-2191: `ut-tdd pr merge` の git 呼び出しの timeout と段階進捗 (Issue #2191)。
const injected = vi.hoisted(() => ({
  /** この subcommand の呼び出しで ETIMEDOUT を投げる。 */
  timeoutOn: "" as
    | ""
    | "fetch"
    | "diff"
    | "worktree-add"
    | "merge-tree"
    | "commit-tree"
    | "rev-parse"
    | "worktree-list",
  /** timeout を投げる前に本物の呼び出しを実行する (途中まで進んだ checkout の再現)。 */
  runBeforeTimeout: false,
  /** preview worktree (`-C <ut-tdd-baseline-preview-*>`) 内のこの subcommand だけ ETIMEDOUT にする。 */
  timeoutInPreview: "" as "" | "merge-base" | "ls-tree" | "show" | "diff",
  calls: [] as { sub: string; timeout: unknown; inPreview: boolean }[],
}));

function subcommand(args: string[]): string {
  const rest = args.filter((_, i) => !(args[i - 1] === "-C" || args[i] === "-C"));
  const named = rest.find((arg, i) => rest[i - 1] !== "-c" && !arg.startsWith("-"));
  if (named === "worktree") return `worktree-${rest[rest.indexOf("worktree") + 1]}`;
  return named ?? "";
}

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: (...args: Parameters<typeof actual.execFileSync>) => {
      const command = String(args[0]);
      const commandArgs = Array.isArray(args[1]) ? args[1].map(String) : [];
      if (command === "git") {
        const sub = subcommand(commandArgs);
        const options = (args[2] ?? {}) as { timeout?: unknown };
        const inPreview = (commandArgs[commandArgs.indexOf("-C") + 1] ?? "").includes(
          "ut-tdd-baseline-preview-",
        );
        injected.calls.push({ sub, timeout: options.timeout, inPreview });
        if (injected.timeoutInPreview !== "" && inPreview && sub === injected.timeoutInPreview) {
          throw Object.assign(new Error(`spawnSync git ETIMEDOUT`), { code: "ETIMEDOUT" });
        }
        if (injected.timeoutOn !== "" && sub === injected.timeoutOn) {
          if (injected.runBeforeTimeout) actual.execFileSync(...args);
          throw Object.assign(new Error(`spawnSync git ETIMEDOUT`), { code: "ETIMEDOUT" });
        }
      }
      return actual.execFileSync(...args);
    },
  };
});

const wrapperBaseline = '{\n  "src/alpha.ts": {"lines": null, "functionExcess": null}\n}\n';
let fixture: Fixture;

function previewDirs(): string[] {
  return readdirSync(dirname(fixture.work)).filter((name) =>
    name.startsWith("ut-tdd-baseline-preview-1559-"),
  );
}

function registeredWorktrees(): string {
  return String(
    realExecFileSync("git", ["-C", fixture.work, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
      windowsHide: true,
    }),
  );
}

function captureStderr<T>(run: () => T): { value: T; lines: string[] } {
  let output = "";
  const write = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    output += String(chunk);
    return true;
  }) as never);
  try {
    const value = run();
    return { value, lines: output.split(/\r?\n/).filter((line) => line !== "") };
  } finally {
    write.mockRestore();
  }
}

describe.sequential("review merge gate git timeout and progress (U-RVMG-2191)", () => {
  heavyBeforeAll("git", () => {
    fixture = buildFixture(
      {
        [TARGET]: separatedFile("const left = 1;", "const right = 1;"),
        [CODE_SIZE_BASELINE_PATH]: wrapperBaseline,
      },
      {
        pr: { [TARGET]: separatedFile("const left = 2;", "const right = 1;") },
        main: { [TARGET]: separatedFile("const left = 1;", "const right = 2;") },
      },
    );
  });

  afterEach(() => {
    injected.timeoutOn = "";
    injected.runBeforeTimeout = false;
    injected.timeoutInPreview = "";
    injected.calls = [];
    vi.restoreAllMocks();
  });

  heavyAfterAll("teardown", () => {
    cleanFixture(fixture);
  });

  it.each([
    ["fetch", "fetch"],
    ["diff", "diff"],
    ["merge-tree", "merge_tree"],
    ["commit-tree", "commit_tree"],
    ["worktree-add", "worktree_add"],
  ] as const)("%s の timeout は git_timeout:%s で拒否し、merge しない", (sub, step) => {
    injected.timeoutOn = sub;
    const { result, merges } = runMerge(fixture);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe(`baseline_conflict_unknown:git_timeout:${step}`);
    expect(merges).toBe(0);
  });

  it.each([
    ["rev-parse", "rev_parse"],
    ["worktree-list", "worktree_list"],
  ] as const)("%s の timeout は review_input_failed:git_timeout:%s で拒否し、merge しない", (sub, step) => {
    injected.timeoutOn = sub;
    const { result, merges } = runMerge(fixture);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe(`review_input_failed:git_timeout:${step}`);
    expect(merges).toBe(0);
  });

  it.each([
    ["merge-base", "merge_base"],
    ["ls-tree", "ls_tree"],
    ["show", "show"],
  ] as const)("preview gate 内の %s の timeout は git_timeout:%s で拒否し、merge しない", (sub, step) => {
    injected.timeoutInPreview = sub;
    const { result, merges } = runMerge(fixture);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe(`baseline_conflict_unknown:git_timeout:${step}`);
    expect(merges).toBe(0);
    expect(previewDirs()).toEqual([]);
  });

  it("preview gate 内の git 呼び出しはすべて有限の timeout を持つ", () => {
    runMerge(fixture);
    const inPreview = injected.calls.filter((call) => call.inPreview);
    expect(inPreview.map((call) => call.sub)).toEqual(
      expect.arrayContaining(["merge-base", "ls-tree", "show"]),
    );
    for (const call of inPreview.filter((c) => !c.sub.startsWith("worktree"))) {
      expect(call.timeout, call.sub).toBe(60_000);
    }
  });

  it("worktree add が途中まで進んでから timeout しても、preview の worktree と directory を残さない", () => {
    injected.timeoutOn = "worktree-add";
    injected.runBeforeTimeout = true;
    const { result } = runMerge(fixture);
    expect(result.reason).toBe("baseline_conflict_unknown:git_timeout:worktree_add");
    expect(previewDirs()).toEqual([]);
    expect(registeredWorktrees()).not.toContain("ut-tdd-baseline-preview-");
  });

  it("各 git 呼び出しに目安の timeout を渡す", () => {
    runMerge(fixture);
    const timeoutOf = (sub: string) => injected.calls.find((call) => call.sub === sub)?.timeout;
    expect(timeoutOf("fetch")).toBe(120_000);
    expect(timeoutOf("diff")).toBe(60_000);
    expect(timeoutOf("worktree-add")).toBe(300_000);
    expect(timeoutOf("merge-tree")).toBe(60_000);
    expect(timeoutOf("commit-tree")).toBe(60_000);
    expect(timeoutOf("rev-parse")).toBe(60_000);
    expect(timeoutOf("worktree-list")).toBe(60_000);
  });

  it("段階ごとの進捗を stderr に 1 行ずつ、順に出す", () => {
    const { lines } = captureStderr(() => runMergeWithPostMerge());
    const stages = lines
      .map((line) => /^pr merge: \[([a-z-]+)\]/.exec(line)?.[1])
      .filter((stage): stage is string => stage !== undefined);
    expect(stages).toEqual([
      "facts",
      "review-inputs",
      "baseline",
      "fetch",
      "preview-checkout",
      "gate-check",
      "merge",
      "post-merge",
    ]);
  });

  it("merge 後の tree 読み取り (git fetch) が timeout しても MERGED のまま返す", () => {
    const { value: result } = captureStderr(() => runMergeWithPostMerge("fetch-timeout"));
    expect(result.ok).toBe(true);
    expect(result.decision).toBe("merge");
    expect(result.reason).toBe("merge_ready");
  });

  it("readMergeCommitTree は fetch の timeout を git_timeout:post_merge_fetch で返す", () => {
    const ports = createGhPrMergePorts({
      execFileSync: ((
        command: string,
        _args: readonly string[],
        options?: { timeout?: number },
      ) => {
        if (command === "gh") return JSON.stringify({ mergeCommit: { oid: "a".repeat(40) } });
        expect(options?.timeout).toBe(120_000);
        throw Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" });
      }) as never,
    });
    expect(() => ports.readMergeCommitTree?.(1559)).toThrow("git_timeout:post_merge_fetch");
  });
});

/** baseline 競合の fixture で、merge 後の tree 読み取りまで通す。 */
function runMergeWithPostMerge(mode: "ok" | "fetch-timeout" = "ok") {
  const { result } = runMerge(fixture, false, undefined, () => {
    if (mode === "fetch-timeout") throw new Error("git_timeout:post_merge_fetch");
    return null;
  });
  return result;
}
