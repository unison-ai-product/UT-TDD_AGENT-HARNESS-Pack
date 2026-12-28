import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkGhLaunches, type GhExemption, scanGhSource } from "./support/gh-launch-fence.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

const snapshotRoot = headSnapshotRoot();

// 免除行 (L6 §8.5a)。起動点の一覧ではなく、性質を満たさない起動の理由だけを持つ。
const exemptions: GhExemption[] = [
  {
    site: "src/cli/review-live.ts:validateLiveReviewSubject",
    kind: "unresolved",
    count: 1,
    oracle: "U-CMDINPUT-018 / U-CMDINPUT-019",
    reason: "共用runnerのoptionsを注入実行子経由で渡す。call siteから解決できない",
  },
  {
    site: "src/feedback/adapters/gh-attestation-verifier.ts:createGhAttestationVerifier",
    kind: "unresolved",
    count: 1,
    oracle: "U-CMDINPUT-018 / U-CMDINPUT-019",
    reason: "既定runnerのoptionsを注入実行子経由で渡す。call siteから解決できない",
  },
  {
    site: "src/feedback/post-merge-backstop.ts:defaultFetchMergedPrPage",
    kind: "timeout-only",
    count: 1,
    oracle: "U-CMDINPUT-025",
    reason: "POST_MERGE_COMMAND_TIMEOUT_MS (10秒) を意図して維持する",
  },
  {
    site: "src/handover/stall-inputs.ts:ghApi",
    kind: "timeout-only",
    count: 1,
    oracle: "CANDIDATE-U-STALL-018",
    reason: "呼出し元が取得の予算の残りから決めたtimeoutMsを渡す",
  },
  {
    site: "src/roadmap/next-fetch.ts:createGhGraphqlRunner",
    kind: "timeout-only",
    count: 1,
    oracle: "CANDIDATE-U-RMNEXT-028",
    reason: "呼出し元が取得の予算の残りから決めたtimeoutMsを渡す",
  },
];

function trackedSources(): { path: string; text: string }[] {
  return execFileSync("git", ["ls-files", "-z", "--", "src"], {
    cwd: snapshotRoot,
    encoding: "utf8",
  })
    .split("\u0000")
    .filter((path) => path.endsWith(".ts"))
    .map((path) => ({ path, text: readFileSync(join(snapshotRoot, path), "utf8") }));
}

const GH_OK =
  '{ timeout: GH_COMMAND_TIMEOUT_MS, env: ghCommandEnv(process.env), encoding: "utf8" }';
const src = (call: string) => [{ path: "src/x.ts", text: `export function f() { ${call}; }` }];

describe("U-CMDINPUT-020 gh runtime options (property fence)", () => {
  it("every gh launch found in src/ has timeout and ghCommandEnv, without a hand-kept list", () => {
    const { launches } = scanGhSource(trackedSources());
    expect(launches.length).toBeGreaterThan(0);
    expect(checkGhLaunches(launches, exemptions)).toEqual([]);
  });
});

describe("CANDIDATE-U-CMDINPUT-029 launch without timeout", () => {
  it("fails without timeout and passes with it", () => {
    const bad = scanGhSource(
      src(`execFileSync("gh", args, { encoding: "utf8", env: ghCommandEnv(process.env) })`),
    );
    expect(checkGhLaunches(bad.launches, [])).toEqual(["gh-launch-without-timeout:src/x.ts:f"]);
    const ok = scanGhSource(src(`execFileSync("gh", args, ${GH_OK})`));
    expect(checkGhLaunches(ok.launches, [])).toEqual([]);
  });
});

describe("CANDIDATE-U-CMDINPUT-030 launch without ghCommandEnv", () => {
  for (const env of ["", ", env: process.env", ', env: { GH_PROMPT_DISABLED: "1" }']) {
    it(`fails for env variant ${env || "(none)"}`, () => {
      const s = scanGhSource(
        src(`spawnSync("gh", args, { timeout: GH_COMMAND_TIMEOUT_MS${env} })`),
      );
      expect(checkGhLaunches(s.launches, [])).toEqual([
        "gh-launch-without-ghcommandenv:src/x.ts:f",
      ]);
    });
  }
});

describe("CANDIDATE-U-CMDINPUT-031 unresolved options and exemptions", () => {
  const unresolved = (count: number): GhExemption => ({
    site: "src/x.ts:f",
    kind: "unresolved",
    count,
    oracle: "U-CMDINPUT-018",
    reason: "injected executor",
  });
  const timeoutOnly = (count: number): GhExemption => ({
    site: "src/x.ts:f",
    kind: "timeout-only",
    count,
    oracle: "U-CMDINPUT-025",
    reason: "10s backstop",
  });
  const run = `run("gh", args, opts)`;
  it("fails an unexempted unresolved launch", () => {
    const s = scanGhSource(src(run));
    expect(checkGhLaunches(s.launches, [])).toEqual(["gh-launch-unresolved-options:src/x.ts:f"]);
    expect(checkGhLaunches(s.launches, [unresolved(1)])).toEqual([]);
  });
  it("fails on count excess, stale rows, and exempting a compliant launch", () => {
    const two = scanGhSource(src(`${run}; ${run}`));
    expect(checkGhLaunches(two.launches, [unresolved(1)]).length).toBeGreaterThan(0);
    const none = scanGhSource(src(`execFileSync("git", args)`));
    const okOne = scanGhSource(src(`execFileSync("gh", args, ${GH_OK})`));
    expect(none.launches).toHaveLength(0);
    expect(checkGhLaunches(okOne.launches, [unresolved(1)]).length).toBeGreaterThan(0);
    expect(checkGhLaunches(okOne.launches, [timeoutOnly(1)]).length).toBeGreaterThan(0);
  });
  it("allows a timeout-only exemption but never waives env", () => {
    const withEnv = scanGhSource(
      src(
        `execFileSync("gh", args, { timeout: POST_MERGE_COMMAND_TIMEOUT_MS, env: ghCommandEnv(process.env) })`,
      ),
    );
    expect(checkGhLaunches(withEnv.launches, [timeoutOnly(1)])).toEqual([]);
    const noEnv = scanGhSource(
      src(`execFileSync("gh", args, { timeout: POST_MERGE_COMMAND_TIMEOUT_MS })`),
    );
    expect(checkGhLaunches(noEnv.launches, [timeoutOnly(1)])).toContain(
      "gh-launch-without-ghcommandenv:src/x.ts:f",
    );
  });
});

describe("CANDIDATE-U-CMDINPUT-032 scan power", () => {
  for (const exec of ["execFileSync", "spawnSync", "spawn", "run", "runGh"]) {
    it(`detects ${exec}`, () => {
      expect(scanGhSource(src(`${exec}("gh", args, opts)`)).launches).toHaveLength(1);
    });
  }
  it("detects the attestation default runner and ignores gh --version", () => {
    const att = [
      {
        path: "src/feedback/adapters/gh-attestation-verifier.ts",
        text: `export function createGhAttestationVerifier() { defaultRunner(binary ?? "gh", args); }`,
      },
    ];
    expect(scanGhSource(att).launches).toHaveLength(1);
    const ver = [
      { path: "src/cli/distribution.ts", text: `function g() { spawnSync("gh", ["--version"]); }` },
    ];
    expect(scanGhSource(ver).launches).toHaveLength(0);
  });
  it("fails the fence when no launch is found", () => {
    expect(checkGhLaunches([], [])).toEqual(["gh-launch-scan-empty"]);
  });
});
