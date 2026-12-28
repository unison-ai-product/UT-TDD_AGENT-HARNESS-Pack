import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerPrHoldCommands } from "../src/cli/pr-hold.ts";
import type { HoldFacts } from "../src/feedback/merge-hold.ts";

// Issue #2793 / CANDIDATE-U-MRDY-020: `pr hold-status --all-open` の CLI 境界 (stdout / stderr / exit code)。
const H = (c: string) => c.repeat(40);
const clean: HoldFacts = { prLabels: [], issues: [], unreadable: [], labelsReadable: true };
const posted: Array<{ sha: string; state: string }> = [];
let viewFails = new Set<number>();
let postFails = new Set<string>();

vi.mock("../src/feedback/merge-hold-status-github.ts", () => ({
  createGhHoldPorts: () => ({
    listOpenPullRequests: (page: number) =>
      page === 1
        ? [
            { number: 3, body: "" },
            { number: 9, body: "", head: { sha: H("b") } },
            { number: 11, body: "", head: { sha: H("c") } },
          ]
        : [],
    viewPullRequest: (pr: number) => {
      if (viewFails.has(pr)) throw new Error(`view ${pr} failed`);
      return { headRefOid: pr === 3 ? H("a") : pr === 9 ? H("b") : H("c"), state: "OPEN" };
    },
    readHoldFacts: () => clean,
    listOpenPullRequestsWithHead: (sha: string) =>
      sha === H("a") ? [3] : sha === H("b") ? [9] : [11],
    listCommitStatuses: (sha: string) =>
      posted
        .filter((p) => p.sha === sha)
        .reverse()
        .map((p) => ({ context: "merge-hold", state: p.state, description: "" })),
    createCommitStatus: (s: { sha: string; state: string }) => {
      if (postFails.has(s.sha)) throw new Error(`post ${s.sha} failed`);
      posted.push({ sha: s.sha, state: s.state });
    },
  }),
}));

async function run(): Promise<{ stderr: string; exitCode: number | undefined }> {
  const program = new Command();
  registerPrHoldCommands(program.command("pr"));
  let stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  process.exitCode = undefined;
  await program.parseAsync(["node", "ut-tdd", "pr", "hold-status", "--all-open"]);
  const exitCode = process.exitCode as number | undefined;
  process.exitCode = undefined;
  return { stderr, exitCode };
}

afterEach(() => {
  vi.restoreAllMocks();
  posted.length = 0;
  viewFails = new Set();
  postFails = new Set();
});

describe("pr hold-status --all-open の CLI 境界 (CANDIDATE-U-MRDY-020)", () => {
  it("CANDIDATE-U-MRDY-020 PR 3 の head 取得が失敗しても後続の PR 9・11 に投稿し、stderr に PR 3 を出して exit 1", async () => {
    viewFails = new Set([3]);
    const { stderr, exitCode } = await run();
    expect(posted.map((p) => p.sha)).toEqual([H("b"), H("c")]);
    expect(stderr).toContain("pr=#3");
    expect(exitCode).toBe(1);
  });

  it("CANDIDATE-U-MRDY-020 1 つの head の投稿が失敗しても他の head に投稿し、失敗した PR を stderr に出して exit 1", async () => {
    postFails = new Set([H("b")]);
    const { stderr, exitCode } = await run();
    expect(posted.map((p) => p.sha)).toEqual([H("a"), H("c")]);
    expect(stderr).toContain("pr=#9");
    expect(exitCode).toBe(1);
  });

  it("CANDIDATE-U-MRDY-020 失敗が無ければ全 head に投稿し exit 0 (未設定)", async () => {
    const { stderr, exitCode } = await run();
    expect(posted).toHaveLength(3);
    expect(stderr).toBe("");
    expect(exitCode).toBeUndefined();
  });
});
