import { describe, expect, it } from "vitest";
import { runDesignProtectionCommand } from "../src/github/design-protection.ts";
import type { GitCommandPort } from "../src/github/git-diff.ts";
import { SystemGitCommandPort } from "../src/github/git-diff.ts";
import {
  type CheckResult,
  fixtureCodemod,
  type RestructureCodemodPort,
  type RestructureMovePin,
} from "./support/design-protection-restructure-fixture.ts";
import {
  fixturePinFrom,
  makeMoveFixture,
} from "./support/design-protection-restructure-move-fixture.ts";
import { removeTestTree } from "./support/temp-tree.ts";

describe("issue #2344 command JSON Red candidates", () => {
  it("U-DPROT-049(a): 034 pass は CLI JSON に restructure-move を含める", {}, () => {
    const fixture = makeMoveFixture({ protectedMove: true });
    const lines: string[] = [];
    try {
      const code = runJsonCommand(fixture, lines, {
        pin: fixturePinFrom(fixture),
        codemod: fixtureCodemod(fixture),
      });
      expect(code).toBe(0);
      const result = readJson(lines);
      expect(result).toMatchObject({
        ok: true,
        classification: "restructure-move",
        violations: [],
        restructure: {
          evaluated: true,
          moveTableSha256: fixture.moveTableSha256,
          handEditsSha256: fixture.handEditsSha256,
          codemodCommit: fixture.base,
          expectedTree: fixture.expectedTree,
          reasons: [],
        },
      });
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("U-DPROT-049(b): 037 block は違反と restructure reason を JSON に保つ", {}, () => {
    const fixture = makeMoveFixture({ protectedMove: true, outsideImplementationEdit: true });
    const lines: string[] = [];
    const baselineLines: string[] = [];
    try {
      const baselineCode = runJsonCommand(fixture, baselineLines, { pin: null });
      const baseline = readJson(baselineLines);
      expect(baselineCode).toBe(1);
      expect(baseline.violations.length).toBeGreaterThan(0);

      const requests: unknown[] = [];
      const code = runJsonCommand(fixture, lines, {
        pin: fixturePinFrom(fixture),
        codemod: fixtureCodemod(fixture, requests),
      });
      expect(code).toBe(1);
      const result = readJson(lines);
      expect(result).toMatchObject({
        ok: false,
        classification: "implementation",
        violations: baseline.violations,
        restructure: {
          evaluated: true,
        },
      });
      expect(result.restructure?.reasons).toEqual([
        expect.objectContaining({ code: "restructure-outside-mismatch", path: "src/b.ts" }),
      ]);
      expect(requests).toHaveLength(1);
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("U-DPROT-049(c): 042(a) codemod failure は JSON block として残る", {}, () => {
    const fixture = makeMoveFixture({ protectedMove: true });
    const lines: string[] = [];
    const requests: unknown[] = [];
    const codemod: RestructureCodemodPort = {
      buildExpectedTree(request) {
        requests.push(request);
        return { ok: false, exitCode: 3, stopReasons: ["unresolved"] };
      },
    };
    try {
      const code = runJsonCommand(fixture, lines, {
        pin: fixturePinFrom(fixture),
        codemod,
      });
      expect(code).toBe(1);
      const result = readJson(lines);
      expect(result).toMatchObject({
        ok: false,
        classification: "implementation",
        violations: expect.arrayContaining([
          expect.objectContaining({ code: "protected-renamed", from: "docs/design/harness/x.md" }),
        ]),
        restructure: {
          evaluated: true,
        },
      });
      const reason = result.restructure?.reasons.find(
        (candidate) => candidate.code === "restructure-codemod-failed",
      );
      expect(reason).toBeDefined();
      expect(reason?.detail).toContain("3");
      expect(reason?.detail).toContain("unresolved");
      expect(requests).toHaveLength(1);
    } finally {
      removeTestTree(fixture.root);
    }
  });
});

function runJsonCommand(
  fixture: ReturnType<typeof makeMoveFixture>,
  lines: string[],
  overrides: { pin?: RestructureMovePin | null; codemod?: RestructureCodemodPort } = {},
): number {
  const git = fixtureGitPort(fixture.root);
  const deps: CommandTestDeps = {
    git,
    write: (line) => lines.push(line),
    pin: "pin" in overrides ? overrides.pin : fixturePinFrom(fixture),
    ...(overrides.codemod ? { codemod: overrides.codemod } : {}),
  };
  return runDesignProtectionCommand(
    ["--base", fixture.base, "--head", fixture.head, "--json"],
    deps,
  );
}

type CommandTestDeps = Parameters<typeof runDesignProtectionCommand>[1] & {
  pin?: RestructureMovePin | null;
  codemod?: RestructureCodemodPort;
};

function fixtureGitPort(root: string): GitCommandPort {
  const git = new SystemGitCommandPort(root);
  return { run: (args) => git.run(args) };
}

function readJson(lines: readonly string[]): CheckResult {
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0] ?? "{}") as CheckResult;
}
