import { beforeEach, describe, expect, it, vi } from "vitest";

const spawnSyncMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawnSync: spawnSyncMock }));

import {
  SESSION_START_ROADMAP_NEXT_TIMEOUT_MS,
  spawnRoadmapNext,
} from "../src/cli/roadmap-next.ts";

describe("#2770 session start の roadmap next 子 process の設定値 (L6 §8.4(2))", () => {
  beforeEach(() => {
    spawnSyncMock.mockReset();
    spawnSyncMock.mockReturnValue({ status: 0, stdout: "", stderr: "" });
  });

  it("CANDIDATE-U-RMNEXT-026 (4b-2): 実起動の spawn 引数の timeout は固定値 10000 ms (定数の参照ではなく値で固定する)", () => {
    spawnRoadmapNext("repo", "claude", "entry.cjs");
    expect(SESSION_START_ROADMAP_NEXT_TIMEOUT_MS).toBe(10_000);
    expect(spawnSyncMock).toHaveBeenCalledTimes(1);
    const [, args, options] = spawnSyncMock.mock.calls[0] as [
      string,
      string[],
      { timeout?: number; cwd?: string },
    ];
    expect(args).toEqual(["entry.cjs", "roadmap", "next", "--lane", "claude"]);
    expect(options.timeout).toBe(10_000);
    expect(options.cwd).toBe("repo");
  });
});
