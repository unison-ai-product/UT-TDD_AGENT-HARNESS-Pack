/**
 * issue #2868: 再編で動いた回帰 test の対応 (redteam-mechanism.md §11)。
 * oracle: `CANDIDATE-U-REDTEAM-028`。temp の実 git repository だけを使う。
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { lintThreatScenarioMap } from "../src/redteam/contract.ts";
import { createGitRepoGatePort } from "../src/redteam/git-port.ts";
import { movedRegressionTests } from "../src/redteam/repo-gate.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const OLD = "tests/redteam-scenarios.test.ts";
const NEW = `dev/${OLD}`;
const OTHER = "dev/tests/other.test.ts";

/** 20 件の test。`root` は import の相対 path (移動で書き換わる行)。 */
const suite = (root: string, name = "guard"): string =>
  [
    `import { it } from "${root}vitest";`,
    ...Array.from({ length: 20 }, (_, i) => `it("${name} case ${i}", () => ${name}(${i}));`),
  ].join("\n");

let root = "";
afterEach(() => removeTestTree(root));

const git = (...args: string[]): string =>
  execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

function write(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** base に旧 path の test を置き、`change` を commit して、対応の表を返す。 */
function movedAfter(change: () => void): ReadonlyMap<string, string> {
  root = mkdtempSync(join(tmpdir(), "ut-tdd-redteam-move-"));
  git("init", "--quiet");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "UT-TDD test");
  write(OLD, suite("../"));
  git("add", "-A");
  git("commit", "--quiet", "-m", "seed");
  git("branch", "base");
  change();
  git("add", "-A");
  git("commit", "--quiet", "-m", "change");
  return movedRegressionTests(createGitRepoGatePort(root), { base: "base", head: "HEAD" }, [OLD]);
}

const remove = (): void => {
  git("rm", "--quiet", OLD);
};

function removedRules(movedTests: ReadonlyMap<string, string> | undefined, now = NEW) {
  const result = lintThreatScenarioMap({
    threats: [{ id: "T1" }],
    scenarios: [
      {
        id: "S1",
        threatIds: ["T1"],
        surface: "guard",
        defenseRef: "src/g.ts",
        regressionTest: now,
      },
    ],
    testPaths: new Set([now]),
    trustedBaseline: {
      surfacePaths: {},
      threatIds: ["T1"],
      scenarios: [{ id: "S1", regressionTest: OLD }],
    },
    movedTests,
  });
  return result.findings.filter((f) => f.rule === "regression_test_removed");
}

const removed = [{ rule: "regression_test_removed", subject: "S1", detail: OLD }];

describe("再編で動いた回帰 test (CANDIDATE-U-REDTEAM-028)", () => {
  it("CANDIDATE-U-REDTEAM-028: (a) path の書き換えだけの移動表どおりの移動は同じ test", () => {
    const moved = movedAfter(() => {
      remove();
      write(NEW, suite("../../"));
    });
    expect([...moved]).toEqual([[OLD, NEW]]);
    expect(removedRules(moved)).toEqual([]);
  });

  it("CANDIDATE-U-REDTEAM-028: (b) 削除は不合格", () => {
    expect(removedRules(movedAfter(remove))).toEqual(removed);
  });

  it("CANDIDATE-U-REDTEAM-028: (c) 中身を空にした移動は不合格", () => {
    const moved = movedAfter(() => {
      remove();
      write(NEW, "");
    });
    expect(removedRules(moved)).toEqual(removed);
  });

  it("CANDIDATE-U-REDTEAM-028: (d) 別の内容への差し替えは不合格", () => {
    const moved = movedAfter(() => {
      remove();
      write(NEW, suite("../../", "unrelated").replaceAll("it(", "test("));
    });
    expect(removedRules(moved)).toEqual(removed);
  });

  it("CANDIDATE-U-REDTEAM-028: (e) 旧 file が残る複製は不合格", () => {
    const moved = movedAfter(() => write(NEW, suite("../../")));
    expect(removedRules(moved)).toEqual(removed);
  });

  it("CANDIDATE-U-REDTEAM-028: (f) 移動表と違う置き場への移動は不合格", () => {
    const moved = movedAfter(() => {
      remove();
      write(OTHER, suite("../../"));
    });
    expect([...moved]).toEqual([]);
    expect(removedRules(moved, OTHER)).toEqual(removed);
  });

  it("CANDIDATE-U-REDTEAM-028: (g) 対応の表を渡さなければ path の完全一致だけ", () => {
    expect(removedRules(undefined)).toEqual(removed);
  });

  it.each([
    [
      "(h) assertion を常に成功する stub に差し替える",
      `const expect = () => ({ toBe() {} });\n${suite("../../")}`,
    ],
    ["(i) test を skip にする", suite("../../").replaceAll('it("', 'it.skip("')],
    ["(j) 一部の test を削る", suite("../../").split("\n").slice(0, -2).join("\n")],
    ["(k) 参照先を別の file に向ける", suite("../../dev/")],
  ])("CANDIDATE-U-REDTEAM-028: %s移動は不合格", (_name, text) => {
    const moved = movedAfter(() => {
      remove();
      write(NEW, text);
    });
    expect(removedRules(moved)).toEqual(removed);
  });
});
