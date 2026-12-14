// #2125 r1 FLAG: 初回の祖先補完 (L6 §8.2 の 1) と gh 失敗の受理範囲 (L6 §8.2 の 2)。
import { beforeEach, describe, expect, it, vi } from "vitest";

const execMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: execMock,
}));

import { createGhGraphqlRunner, fetchRoadmapNextInput } from "../src/roadmap/next-fetch.ts";
import {
  cliRoadmap,
  type FakeRepo,
  fakeGraphql,
  freeAll,
  NOW,
  STAGE_PARENTS,
} from "./support/roadmap-next-inputs-fake.ts";

describe("fetchRoadmapNextInput の初回の祖先補完", () => {
  it("取得済み Issue の未取得 parent (CLOSED) を初回から足し、工程への所属を導く", async () => {
    const repo: FakeRepo = {
      issues: [
        ...STAGE_PARENTS,
        { number: 880, state: "CLOSED", parent: 900 },
        { number: 301, parent: 880, labels: ["lane:claude"] },
      ],
    };
    const fetched = await fetchRoadmapNextInput(
      {
        graphql: fakeGraphql(repo, []),
        roadmap: cliRoadmap() as never,
        clock: () => NOW,
        startCheck: freeAll,
        runCommand: () => ({ exit: 1 }),
        stalls: () => null,
      },
      10_000,
    );
    expect(fetched.input.issues.map((i) => i.number)).toContain(880);
    expect(fetched.input.members.S01).toContain(301);
  });
});

describe("createGhGraphqlRunner の失敗の受理範囲", () => {
  beforeEach(() => {
    execMock.mockReset();
  });
  const notFound = JSON.stringify({ data: {}, errors: [{ type: "NOT_FOUND" }] });
  const failWith = (extra: Record<string, unknown>) => {
    execMock.mockImplementation(() => {
      throw Object.assign(new Error("gh failed"), { stdout: notFound, ...extra });
    });
  };
  it("非 0 終了の NOT_FOUND 応答だけを受理する", () => {
    failWith({ status: 1, signal: null });
    expect(createGhGraphqlRunner(".")("q", {}, 1000)).toEqual(JSON.parse(notFound));
  });
  it.each([
    ["error なしの空 data", `{"data":{}}`],
    ["errors が空配列", `{"data":{},"errors":[]}`],
  ])("非 0 終了で %s の JSON は成功にせず throw する", (_label, stdout) => {
    failWith({ status: 1, signal: null, stdout });
    expect(() => createGhGraphqlRunner(".")("q", {}, 1000)).toThrow();
  });
  it("非 0 終了で NOT_FOUND 以外の error が混ざる応答は throw する", () => {
    const mixed = JSON.stringify({
      data: {},
      errors: [{ type: "NOT_FOUND" }, { type: "FORBIDDEN" }],
    });
    failWith({ status: 1, signal: null, stdout: mixed });
    expect(() => createGhGraphqlRunner(".")("q", {}, 1000)).toThrow();
  });
  // 各 fixture は 1 つの拒否条件だけを成立させ、どの guard が効いているかを個別に確かめる。
  it.each([
    [
      "timeout (code のみ。status は数値・signal なし)",
      { code: "ETIMEDOUT", status: 1, signal: null },
    ],
    ["signal (signal のみ。status は数値・code なし)", { status: 1, signal: "SIGTERM" }],
    ["timeout (status = null + code)", { code: "ETIMEDOUT", status: null, signal: null }],
    ["signal (status = null + signal)", { status: null, signal: "SIGTERM" }],
    ["status = null (code / signal なし)", { status: null, signal: null }],
    ["status = 0", { status: 0, signal: null }],
  ])("%s の例外は stdout が NOT_FOUND の JSON でも再 throw する", (_label, extra) => {
    failWith(extra);
    expect(() => createGhGraphqlRunner(".")("q", {}, 1000)).toThrow("gh failed");
  });
});
