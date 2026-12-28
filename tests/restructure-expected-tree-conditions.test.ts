// oracle: dev/docs/test-design/harness/L7-unit/L7-design-protection-diff-gate-test-design.md §6
// 期待 tree の生成の入口の事後条件と理由 code。
import { describe, expect, it } from "vitest";
import { buildTrustedRestructureExpectedTree } from "../src/github/design-protection-restructure-expected-tree.ts";
import { BOOKKEEPING_PATHS } from "../src/github/design-protection-restructure-inputs.ts";
import { SystemGitCommandPort } from "../src/github/git-diff.ts";
import {
  buildFromFixture,
  fixtureCodemod,
} from "./support/design-protection-restructure-evaluate.ts";
import type {
  RestructureCodemodPort,
  RestructureMovePin,
} from "./support/design-protection-restructure-fixture.ts";
import { makeMoveFixture } from "./support/design-protection-restructure-move-fixture.ts";
import { removeTestTree } from "./support/temp-tree.ts";

type Fixture = ReturnType<typeof makeMoveFixture>;

function reasonCodes(result: ReturnType<typeof buildFromFixture>): string[] {
  return result.ok ? [] : result.reasons.map((reason) => reason.code);
}

type Built = Extract<ReturnType<RestructureCodemodPort["buildExpectedTree"]>, { ok: true }>;

function pinOf(fixture: Fixture): RestructureMovePin {
  return {
    moveTablePath: fixture.moveTablePath,
    moveTableSha256: fixture.moveTableSha256,
    handEditsPath: fixture.handEditsPath,
    handEditsSha256: fixture.handEditsSha256,
    codemodEntryPath: fixture.codemodEntryPath,
    resolutionsSha256: fixture.resolutionsSha256,
  };
}

/** fixture の port の成功結果を書き換えて、生成の入口の事後条件を観測する。 */
function buildWithPort(fixture: Fixture, change: (built: Built) => Built) {
  return buildTrustedRestructureExpectedTree({
    git: new SystemGitCommandPort(fixture.root),
    trustedBase: fixture.base,
    pin: pinOf(fixture),
    codemod: {
      buildExpectedTree: (request) => {
        const built = fixtureCodemod(fixture).buildExpectedTree(request);
        if (!built.ok) throw new Error("fixture codemod failed");
        return change(built);
      },
    },
  });
}

describe("生成の入口の事後条件と理由 code", () => {
  it("CANDIDATE-U-DPROT-086: 報告や有効 tree が固定した入力とずれたら期待 tree を返さない", () => {
    const fixture = makeMoveFixture({ protectedMove: true });
    try {
      expect(buildWithPort(fixture, (built) => built)).toMatchObject({ ok: true });
      const otherTree = buildWithPort(fixture, (built) => ({
        ...built,
        report: { ...(built.report as object), effective_tree: "f".repeat(40) },
      }));
      expect(reasonCodes(otherTree)).toEqual(["restructure-codemod-failed"]);
      const extraOverlay = buildWithPort(fixture, (built) => {
        const entries = new Map(built.effectiveTreeEntries);
        const target = [...entries.values()].find(
          (entry) => !(BOOKKEEPING_PATHS as readonly string[]).includes(entry.path),
        );
        if (!target) throw new Error("fixture has no non-bookkeeping entry");
        entries.set(target.path, { ...target, oid: "f".repeat(40) });
        return { ...built, effectiveTreeEntries: entries };
      });
      expect(reasonCodes(extraOverlay)).toEqual(["restructure-codemod-failed"]);
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("CANDIDATE-U-DPROT-087: 手解決の候補が記帳の path にあれば restructure-bookkeeping-invalid", () => {
    const fixture = makeMoveFixture({ protectedMove: true });
    try {
      const result = buildWithPort(fixture, (built) => ({
        ...built,
        report: {
          ...(built.report as object),
          stop_reasons: [{ occurrences: [{ kind: "ambiguous", file: BOOKKEEPING_PATHS[0] }] }],
        },
      }));
      expect(result).toMatchObject({
        ok: false,
        reasons: [{ code: "restructure-bookkeeping-invalid", path: BOOKKEEPING_PATHS[0] }],
      });
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("CANDIDATE-U-DPROT-088: 入力の欠落と port の失敗を、それぞれの理由 code で返す", () => {
    const fixture = makeMoveFixture({ protectedMove: true });
    try {
      const pin = pinOf(fixture);
      const requests: unknown[] = [];
      const build = (overrides: Parameters<typeof buildFromFixture>[2]) =>
        reasonCodes(buildFromFixture(fixture, requests, overrides));
      expect(build({ baseRef: "f".repeat(40) })).toEqual(["restructure-input-missing"]);
      expect(build({ pin: { ...pin, moveTableSha256: "x" } })).toEqual([
        "restructure-input-missing",
      ]);
      expect(build({ pin: { ...pin, moveTablePath: "docs/absent.json" } })).toEqual([
        "restructure-table-missing",
      ]);
      expect(build({ pin: { ...pin, handEditsPath: "docs/absent.json" } })).toEqual([
        "restructure-hand-edits-missing",
      ]);
      expect(requests).toHaveLength(0);
      const failed = buildTrustedRestructureExpectedTree({
        git: new SystemGitCommandPort(fixture.root),
        trustedBase: fixture.base,
        pin,
        codemod: {
          buildExpectedTree: () => ({ ok: false, exitCode: 3, stopReasons: ["unresolved"] }),
        },
      });
      expect(reasonCodes(failed)).toEqual(["restructure-codemod-failed"]);
    } finally {
      removeTestTree(fixture.root);
    }
  });
});
