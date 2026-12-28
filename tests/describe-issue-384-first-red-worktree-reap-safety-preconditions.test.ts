import { describe, expect, it } from "vitest";
import { importRepoModule } from "./support/repo-layout.ts";

const now = "2026-12-11T12:00:00.000Z";

type ReapFacts = {
  targetPath: string;
  primary: boolean;
  registered: boolean;
  canonicalRoot: string;
  callerCwd: string;
  now: string;
  lease:
    | { state: "absent" }
    | { state: "valid"; pidAlive: boolean; startTimeMatches?: boolean; updatedAt: string }
    | { state: "invalid" | "unreadable" };
  worktreeFiles: Array<{ path: string; mtime: string | "unreadable" }>;
};

type EvaluateReap = (
  facts: ReapFacts,
  record: undefined,
  context: { state: "stale" | "merged"; now: string },
) => { allow: true; mergedClean: boolean } | { allow: false; reason: string };

function isMissingContractModule(error: unknown, suffix: string): boolean {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "ERR_MODULE_NOT_FOUND") {
    return false;
  }
  const missingTarget = error.message.split(" imported from ", 1)[0]?.replaceAll("\\", "/");
  return (
    missingTarget?.includes("Cannot find module") === true &&
    missingTarget.endsWith(`/src/runtime/worktree-retention/${suffix}`)
  );
}

async function evaluator(): Promise<EvaluateReap | undefined> {
  const path = "src/runtime/worktree-retention/domain/index.ts";
  let mod: { evaluateReap?: EvaluateReap };
  try {
    mod = (await importRepoModule(path)) as { evaluateReap?: EvaluateReap };
  } catch (error) {
    if (isMissingContractModule(error, "domain/index.ts")) return undefined;
    throw error;
  }
  return typeof mod.evaluateReap === "function" ? mod.evaluateReap : undefined;
}

function facts(overrides: Partial<ReapFacts> = {}): ReapFacts {
  return {
    targetPath: "C:/dev/worker-384",
    primary: false,
    registered: true,
    canonicalRoot: "C:/dev",
    callerCwd: "C:/dev/UT-TDD-agent-harness",
    now,
    lease: { state: "absent" },
    worktreeFiles: [{ path: "C:/dev/worker-384/src/change.ts", mtime: "2026-12-11T05:59:59.000Z" }],
    ...overrides,
  };
}

describe("issue #384 first Red: worktree reap safety preconditions", () => {
  it("U-WTLIFE-004: recent/exact-boundary mtimes block; old or excluded-only mtimes allow", async () => {
    const evaluateReap = await evaluator();
    expect(typeof evaluateReap).toBe("function");
    if (evaluateReap === undefined) return;
    const exact = evaluateReap(
      facts({
        worktreeFiles: [{ path: "C:/dev/worker-384/a", mtime: "2026-12-11T06:00:00.000Z" }],
      }),
      undefined,
      { state: "stale", now },
    );
    expect(exact).toEqual({ allow: false, reason: "active_recently" });

    const older = evaluateReap(
      facts({
        worktreeFiles: [{ path: "C:/dev/worker-384/a", mtime: "2026-12-11T05:59:59.000Z" }],
      }),
      undefined,
      { state: "stale", now },
    );
    expect(older).toEqual({ allow: true, mergedClean: false });

    const recent = evaluateReap(
      facts({
        worktreeFiles: [{ path: "C:/dev/worker-384/a", mtime: "2026-12-11T11:59:59.000Z" }],
      }),
      undefined,
      { state: "stale", now },
    );
    expect(recent).toEqual({ allow: false, reason: "active_recently" });

    const excludedOnly = evaluateReap(
      facts({
        worktreeFiles: [
          { path: "C:/dev/worker-384/src/change.ts", mtime: "2026-12-11T05:00:00.000Z" },
          {
            path: "C:/dev/worker-384/node_modules/pkg/index.js",
            mtime: "2026-12-11T11:59:59.000Z",
          },
          { path: "C:/dev/worker-384/.git/index", mtime: "2026-12-11T11:59:59.000Z" },
        ],
      }),
      undefined,
      { state: "stale", now },
    );
    expect(excludedOnly).toEqual({ allow: true, mergedClean: false });
  });

  it("U-WTLIFE-013: a live matching lease denies reap regardless of old mtime", async () => {
    const evaluateReap = await evaluator();
    expect(typeof evaluateReap).toBe("function");
    if (evaluateReap === undefined) return;
    const result = evaluateReap(
      facts({
        lease: {
          state: "valid",
          pidAlive: true,
          startTimeMatches: true,
          updatedAt: "2026-12-10T00:00:00.000Z",
        },
        worktreeFiles: [{ path: "C:/dev/worker-384/a", mtime: "2026-12-10T00:00:00.000Z" }],
      }),
      undefined,
      { state: "stale", now },
    );
    expect(result).toEqual({ allow: false, reason: "lease_alive" });
  });

  it("U-WTLIFE-013: absent lease is not proof of inactivity when mtime is recent", async () => {
    const evaluateReap = await evaluator();
    expect(typeof evaluateReap).toBe("function");
    if (evaluateReap === undefined) return;
    const result = evaluateReap(
      facts({
        worktreeFiles: [{ path: "C:/dev/worker-384/a", mtime: "2026-12-11T11:59:59.000Z" }],
      }),
      undefined,
      { state: "stale", now },
    );
    expect(result).toEqual({ allow: false, reason: "active_recently" });
  });

  it("U-WTLIFE-013: lease cases (b)-(i) preserve each deny/allow branch", async () => {
    const evaluateReap = await evaluator();
    expect(typeof evaluateReap).toBe("function");
    if (evaluateReap === undefined) return;
    const cases: Array<[string, ReapFacts, Partial<ReturnType<EvaluateReap>>]> = [
      [
        "(b) live pid with recent lease",
        facts({
          lease: {
            state: "valid",
            pidAlive: true,
            startTimeMatches: true,
            updatedAt: "2026-12-11T11:59:59.000Z",
          },
        }),
        { allow: false, reason: "lease_alive" },
      ],
      [
        "(c) dead pid with old lease and old mtime",
        facts({
          lease: {
            state: "valid",
            pidAlive: false,
            startTimeMatches: false,
            updatedAt: "2026-12-10T00:00:00.000Z",
          },
        }),
        { allow: true },
      ],
      [
        "(d) dead pid with recent lease",
        facts({
          lease: {
            state: "valid",
            pidAlive: false,
            startTimeMatches: false,
            updatedAt: "2026-12-11T11:59:59.000Z",
          },
        }),
        { allow: false, reason: "lease_active" },
      ],
      [
        "lease updated exactly six hours ago remains active",
        facts({
          lease: {
            state: "valid",
            pidAlive: false,
            startTimeMatches: false,
            updatedAt: "2026-12-11T06:00:00.000Z",
          },
        }),
        { allow: false, reason: "lease_active" },
      ],
      [
        "lease updated six hours and one second ago is inactive",
        facts({
          lease: {
            state: "valid",
            pidAlive: false,
            startTimeMatches: false,
            updatedAt: "2026-12-11T05:59:59.000Z",
          },
        }),
        { allow: true, mergedClean: false },
      ],
      [
        "live pid with unknown start time remains protected",
        facts({
          lease: {
            state: "valid",
            pidAlive: true,
            updatedAt: "2026-12-10T00:00:00.000Z",
          },
        }),
        { allow: false, reason: "lease_alive" },
      ],
      [
        "reused pid with stale lease and old mtime is inactive",
        facts({
          lease: {
            state: "valid",
            pidAlive: true,
            startTimeMatches: false,
            updatedAt: "2026-12-11T05:59:59.000Z",
          },
        }),
        { allow: true, mergedClean: false },
      ],
      [
        "reused pid with recent lease remains active",
        facts({
          lease: {
            state: "valid",
            pidAlive: true,
            startTimeMatches: false,
            updatedAt: "2026-12-11T11:59:59.000Z",
          },
        }),
        { allow: false, reason: "lease_active" },
      ],
      [
        "(e) malformed JSON lease",
        facts({ lease: { state: "invalid" } }),
        { allow: false, reason: "activity_unknown" },
      ],
      [
        "(f) unreadable lease",
        facts({ lease: { state: "unreadable" } }),
        { allow: false, reason: "activity_unknown" },
      ],
      [
        "(g) absent lease with old mtime",
        facts({
          worktreeFiles: [{ path: "C:/dev/worker-384/a", mtime: "2026-12-10T00:00:00.000Z" }],
        }),
        { allow: true },
      ],
      [
        "(i) caller cwd is inside target worktree",
        facts({ callerCwd: "C:/dev/worker-384/nested" }),
        { allow: false, reason: "current_cwd" },
      ],
      [
        "caller cwd with an unnormalized path fails closed",
        facts({ callerCwd: "C:/dev/worker-384/./nested" }),
        { allow: false, reason: "activity_unknown" },
      ],
      [
        "empty caller cwd fails closed",
        facts({ callerCwd: "" }),
        { allow: false, reason: "activity_unknown" },
      ],
      [
        "caller cwd comparison is case-insensitive on Windows",
        facts({ callerCwd: "c:/DEV/WORKER-384/nested" }),
        { allow: false, reason: "current_cwd" },
      ],
      [
        "caller cwd whose name only shares the target prefix is outside",
        facts({ callerCwd: "C:/dev/worker-384-other/nested" }),
        { allow: true, mergedClean: false },
      ],
    ];
    for (const [branch, input, expected] of cases) {
      expect(evaluateReap(input, undefined, { state: "stale", now }), branch).toMatchObject(
        expected,
      );
    }
    expect(
      evaluateReap(facts({ now: "2026-12-11T11:59:59.000Z" }), undefined, { state: "stale", now }),
    ).toEqual({ allow: false, reason: "activity_unknown" });
    expect(evaluateReap(facts(), undefined, { state: "stale", now: "not-a-time" })).toEqual({
      allow: false,
      reason: "activity_unknown",
    });
  });

  it("U-WTLIFE-014: primary, unregistered, and external roots are typed denials", async () => {
    const evaluateReap = await evaluator();
    expect(typeof evaluateReap).toBe("function");
    if (evaluateReap === undefined) return;
    const cases: Array<[ReapFacts, string]> = [
      [facts({ primary: true }), "protected_target"],
      [facts({ registered: false }), "protected_target"],
      [facts({ targetPath: "D:/outside/worker-384" }), "protected_target"],
      [facts({ targetPath: "C:/dev/ut-review-worker-384" }), "protected_target"],
      [facts({ canonicalRoot: "D:/other", targetPath: "D:/other/worker-384" }), "protected_target"],
      [facts({ targetPath: "C:/dev/nested/worker-384" }), "protected_target"],
      [facts({ targetPath: "C:/dev/./worker-384" }), "protected_target"],
      [facts({ targetPath: "\\dev\\worker-384" }), "protected_target"],
    ];
    for (const [input, reason] of cases) {
      expect(evaluateReap(input, undefined, { state: "stale", now })).toEqual({
        allow: false,
        reason,
      });
    }
  });

  it("U-WTLIFE-045: unreadable file mtime denies as activity_unknown", async () => {
    const evaluateReap = await evaluator();
    expect(typeof evaluateReap).toBe("function");
    if (evaluateReap === undefined) return;
    const result = evaluateReap(
      facts({ worktreeFiles: [{ path: "C:/dev/worker-384/a", mtime: "unreadable" }] }),
      undefined,
      { state: "stale", now },
    );
    expect(result).toEqual({ allow: false, reason: "activity_unknown" });
  });
});
