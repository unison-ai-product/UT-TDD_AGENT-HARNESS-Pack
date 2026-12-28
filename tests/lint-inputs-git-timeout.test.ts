import { afterEach, describe, expect, it, vi } from "vitest";

// U-RVMG-2191: lint adapter の git 呼び出しは有限の timeout を持ち、超過は git_timeout:<step> で投げる。
const injected = vi.hoisted(() => ({
  timeoutOn: "" as string,
  failOn: "" as string,
  /** 指定すると path 単体の ls-tree は「無い」と答え、旧配置を探す一覧の ls-tree だけがこの失敗になる。 */
  movedLookup: "" as "" | "timeout" | "fail",
  calls: [] as { sub: string; timeout: unknown }[],
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: (...args: Parameters<typeof actual.execFileSync>) => {
      const commandArgs = Array.isArray(args[1]) ? args[1].map(String) : [];
      const sub = commandArgs[2] ?? "";
      const options = (args[2] ?? {}) as { timeout?: unknown };
      injected.calls.push({ sub, timeout: options.timeout });
      if (sub === injected.failOn) throw Object.assign(new Error("git failed"), { status: 128 });
      if (sub === injected.timeoutOn) {
        throw Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" });
      }
      if (sub === "ls-tree" && injected.movedLookup !== "") {
        const specs = commandArgs.slice(commandArgs.indexOf("--") + 1);
        if (specs.length === 1) return "";
        throw injected.movedLookup === "timeout"
          ? Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" })
          : Object.assign(new Error("git failed"), { status: 128 });
      }
      if (sub === "merge-base") return "abc123\n";
      if (sub === "ls-tree") return "some/path\n";
      if (sub === "show") return "{}";
      return "";
    },
  };
});

import {
  checkCodeSize,
  loadCodeSizeMergeBaseMeasures,
  loadPreviousCodeSizeBaseline,
  loadRenamedCodeFiles,
} from "../src/lint/code-size-inputs.ts";
import {
  checkDocSplit,
  loadMergeBaseMeasures,
  loadPreviousDocSplitBaseline,
  loadRenamedDocs,
} from "../src/lint/doc-split-inputs.ts";

const ROOT = "C:/nonexistent-repo-root-2191";

afterEach(() => {
  injected.timeoutOn = "";
  injected.failOn = "";
  injected.movedLookup = "";
  injected.calls = [];
});

describe("lint adapter git timeout (U-RVMG-2191)", () => {
  const loaders: [string, () => unknown][] = [
    ["code-size previous baseline", () => loadPreviousCodeSizeBaseline(ROOT)],
    ["code-size merge-base measures", () => loadCodeSizeMergeBaseMeasures(ROOT, ["src/a.ts"])],
    ["code-size renames", () => loadRenamedCodeFiles(ROOT)],
    ["doc-split previous baseline", () => loadPreviousDocSplitBaseline(ROOT)],
    [
      "doc-split merge-base measures",
      () => loadMergeBaseMeasures(ROOT, ["docs/design/harness/a.md"]),
    ],
    ["doc-split renames", () => loadRenamedDocs(ROOT)],
  ];
  const stepOf: Record<string, string> = {
    "merge-base": "merge_base",
    "ls-tree": "ls_tree",
    show: "show",
    diff: "diff",
  };
  const used: Record<string, string[]> = {
    "merge-base": loaders.map(([name]) => name),
    "ls-tree": loaders
      .slice(0, 2)
      .concat(loaders.slice(3, 5))
      .map(([name]) => name),
    show: loaders
      .slice(0, 2)
      .concat(loaders.slice(3, 5))
      .map(([name]) => name),
    diff: ["code-size renames", "doc-split renames"],
  };

  it.each(Object.keys(stepOf))("%s の timeout は git_timeout:<step> で投げる", (sub) => {
    injected.timeoutOn = sub;
    for (const [name, run] of loaders) {
      if (!used[sub]?.includes(name)) continue;
      expect(run, `${name}/${sub}`).toThrow(`git_timeout:${stepOf[sub]}`);
    }
  });

  it("checkCodeSize / checkDocSplit は timeout を fail-close の例外で伝える", () => {
    injected.timeoutOn = "merge-base";
    expect(() => checkCodeSize(ROOT)).toThrow("git_timeout:merge_base");
    expect(() => checkDocSplit(ROOT)).toThrow("git_timeout:merge_base");
  });

  it("すべての git 呼び出しに有限の timeout (60s) を渡す", () => {
    for (const [, run] of loaders) run();
    const subs = new Set(injected.calls.map((call) => call.sub));
    expect([...subs]).toEqual(expect.arrayContaining(["merge-base", "ls-tree", "show", "diff"]));
    for (const call of injected.calls) expect(call.timeout, call.sub).toBe(60_000);
  });

  it("timeout 以外の git 失敗は従来どおり null (unreadable) のまま", () => {
    injected.failOn = "merge-base";
    expect(loadPreviousCodeSizeBaseline(ROOT)).toEqual({ kind: "unreadable" });
    expect(loadPreviousDocSplitBaseline(ROOT)).toEqual({ kind: "unreadable" });
  });

  it("旧配置を探す ls-tree の timeout と失敗を「基準なし」と扱わない (#2876)", () => {
    const previous = [loadPreviousCodeSizeBaseline, loadPreviousDocSplitBaseline];
    injected.movedLookup = "timeout";
    for (const load of previous) expect(() => load(ROOT)).toThrow("git_timeout:ls_tree");
    const lookups = injected.calls.filter((call) => call.sub === "ls-tree");
    expect(lookups).toHaveLength(4);
    for (const call of lookups) expect(call.timeout).toBe(60_000);
    injected.movedLookup = "fail";
    for (const load of previous) expect(load(ROOT)).toEqual({ kind: "unreadable" });
  });
});
