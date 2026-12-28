/**
 * issue #2115 (FR-064 / AC-077) の Red の fixture の健全性と、既存の挙動の固定 (通常 test)。
 * 実装 (Green) に依存せず成功する。oracle 本体 (`it.fails`) は
 * `ci-unit-selection-red.test.ts` (014〜018) と `ci-unit-admission-red.test.ts` (013・019〜023)。
 *
 * - 013: fail-fast の判定は `if` の式を (event, 軽量 2 単位の結果) の場面ごとに評価する。方式 (needs / gate job) の
 *   違いと、同じ挙動の別の綴り (`!cancelled()`、workflow 全体の permissions) の正常例は通り、変異は落ちる。
 * - 022・023: 集約の受け入れ step と shadow の step は、node の command として呼ばれ、失敗を握り潰さない。
 * - module が在るなら、契約が名指しする 2 関数を export していること (不在以外の理由で `it.fails` が成功しない)。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  aggregateAdmissionViolations,
  failFastViolations,
  installGateMethod,
  installNeedsMethod,
  installShadowStep,
  installStep,
  shadowViolations,
} from "./support/ci-fail-fast-fixture.ts";
import {
  baselineWorkflow,
  equivalentMethods,
  failFastMutations,
} from "./support/ci-fail-fast-mutations.ts";
import { runAggregateGate } from "./support/ci-job-split-aggregate.ts";
import { HEAVY, LIGHT, UNITS } from "./support/ci-unit-selection-fixture.ts";
import { classifyWith, loadModule, MODULE_PATH } from "./support/ci-unit-selection-load.ts";
import { loadIfPresent, moduleLoadState } from "./support/human-free-acceptance-fixtures.ts";
import { workspaceRead } from "./support/workspace-roots.ts";

/** Green の機構を除いた基準の workflow (実 workflow の判定は oracle 013・022・023)。 */
const workflow = baselineWorkflow();
const NODE_STEP =
  "node src/cli.ts github ci-unit-selection --admit --expected dev/tests/fixtures/ci/expected.json";
const allSuccess = () =>
  Object.fromEntries(["classify", ...UNITS].map((jobId) => [jobId, "success"])) as Record<
    string,
    string
  >;

describe("Issue #2115 Red: fixture の健全性と既存の挙動の固定", () => {
  it("019: pull_request の文書だけの変更は doc、pull_request 以外の event の固定が無いと push も doc になる", () => {
    expect(classifyWith("pull_request", ["docs/archive/note.md"]).lane).toBe("doc");
    expect(classifyWith("pull_request", ["src/cli.ts"]).lane).toBe("full");
    expect(classifyWith("workflow_dispatch", ["docs/archive/note.md"]).lane).toBe("full");
  });

  it("013: fail-fast の判定は、方式と綴りの違う正常例を通し、変異を落とす", () => {
    expect(failFastViolations(installNeedsMethod(workflow))).toEqual([]);
    expect(failFastViolations(installGateMethod(workflow))).toEqual([]);
    for (const [name, wf] of Object.entries(equivalentMethods()))
      expect(failFastViolations(wf), name).toEqual([]);
  }, 300_000);

  for (const chunk of [0, 1, 2, 3])
    it(`013: fail-fast の変異は違反になる (${chunk + 1}/4)`, () => {
      const entries = Object.entries(failFastMutations());
      expect(entries.length).toBeGreaterThanOrEqual(30);
      for (const [name, mutated] of entries.filter((_, i) => i % 4 === chunk))
        expect(failFastViolations(mutated).length, name).toBeGreaterThan(0);
    }, 300_000);

  it("013: 基準の workflow は、Windows の strategy は契約どおりで、止める機構と summary が無い", () => {
    const violations = failFastViolations(workflow);
    expect(violations).toEqual(
      expect.arrayContaining(["no_fail_fast_mechanism", "summary_missing"]),
    );
    expect(violations.filter((v) => v.startsWith("windows_"))).toEqual([]);
  });

  it("013: 集約は、cancelled の単位、または軽量単位の failure があれば、他の success があっても失敗する", () => {
    for (const job of HEAVY) {
      const result = runAggregateGate(workflow, { ...allSuccess(), [job]: "cancelled" }, "full");
      expect(result.error).toBeUndefined();
      expect(result.status, job).not.toBe(0);
      expect(result.status).not.toBeNull();
    }
    for (const light of LIGHT) {
      const result = runAggregateGate(workflow, { ...allSuccess(), [light]: "failure" }, "full");
      expect(result.status, light).not.toBe(0);
      expect(result.status).not.toBeNull();
    }
  }, 120_000);

  it("022: 集約の受け入れ step の判定は、node の command を通し、呼ばない・握り潰す・workflow から期待を作る step を落とす", () => {
    expect(aggregateAdmissionViolations(workflow)).toEqual(["no_admission_step"]);
    const ok = installStep(workflow, "harness-check", { name: "admit", run: NODE_STEP });
    expect(aggregateAdmissionViolations(ok)).toEqual([]);
    // rule_digest 用に workflow を読む参照は、期待の生成元ではないので許す
    const digest = installStep(workflow, "harness-check", {
      name: "admit",
      run: `${NODE_STEP} --rule-workflow .github/workflows/harness-check.yml`,
    });
    expect(aggregateAdmissionViolations(digest)).toEqual([]);
    // 先行 step の結果は、行の見かけではなく shell の制御フローを反映した終了結果で決まる
    const withPrior = (run: string) =>
      aggregateAdmissionViolations(
        installStep(
          installStep(workflow, "harness-check", { name: "prior", run }),
          "harness-check",
          {
            name: "admit",
            run: NODE_STEP,
          },
        ),
      );
    expect(withPrior("exit 1 # stop")).toContain("admission_step_not_run");
    expect(withPrior("exit 1; node --version")).toContain("admission_step_not_run");
    expect(withPrior("node --version; exit 1")).toContain("admission_step_not_run");
    expect(withPrior("node --version && echo ok")).toEqual([]);
    expect(withPrior("if false; then\n  exit 1\nfi")).toEqual([]);
    const bad: Record<string, Parameters<typeof installStep>[2]> = {
      "echo only": { name: "admit", run: "echo ci-unit-selection" },
      "failure swallowed": { name: "admit", run: `${NODE_STEP} || true` },
      "continue-on-error": { name: "admit", run: NODE_STEP, "continue-on-error": true },
      "step never runs (if: false)": { name: "admit", run: NODE_STEP, if: false },
      "selection name only in a comment": {
        name: "admit",
        run: "node --version # ci-unit-selection",
      },
      "expected from workflow": {
        name: "admit",
        run: `${NODE_STEP} --expected-from .github/workflows/harness-check.yml`,
      },
    };
    for (const [name, step] of Object.entries(bad))
      expect(
        aggregateAdmissionViolations(installStep(workflow, "harness-check", step)).length,
        name,
      ).toBeGreaterThan(0);
  });

  it("023: shadow の step の判定は、node の command を通し、enabled: true と握り潰しを落とす", () => {
    expect(shadowViolations(workflow)).toEqual(["no_shadow_step"]);
    const shadow = installShadowStep(workflow, "node src/cli.ts github ci-unit-selection --shadow");
    expect(shadowViolations(shadow)).toEqual([]);
    // 軽量単位が failure・重い単位が cancelled の run では、集約の require step が失敗するので、always() の無い shadow は走らない
    const noAlways = installStep(workflow, "harness-check", {
      name: "shadow",
      run: "node src/cli.ts github ci-unit-selection --shadow",
    });
    expect(shadowViolations(noAlways)).toContain("shadow_step_not_run");
    for (const text of [
      "node src/cli.ts github ci-unit-selection --enabled",
      "node src/cli.ts github ci-unit-selection --enabled true",
      "node src/cli.ts github ci-unit-selection --shadow enabled=true",
      "echo ci-unit-selection",
      "node --version # ci-unit-selection",
      "node src/cli.ts github ci-unit-selection --shadow || true",
    ])
      expect(shadowViolations(installShadowStep(workflow, text)).length, text).toBeGreaterThan(0);
  });

  it("module が在れば、契約が名指しする 2 関数を export する (不在以外の理由で it.fails が成功しない)", async () => {
    const state = await moduleLoadState(MODULE_PATH, loadModule);
    expect(["absent", "loaded"]).toContain(state);
    if (state === "loaded") {
      const mod = await loadIfPresent<Record<string, unknown>>(MODULE_PATH, loadModule);
      expect(typeof mod.deriveUnitSelection).toBe("function");
      expect(typeof mod.admitUnitRun).toBe("function");
    }
  });

  it("022: merge gate の判定コードに、本機能のための分岐が無い", () => {
    const root = workspaceRead({
      id: "ci-unit-selection-merge-gate-scan",
      mode: "head_snapshot",
      reason: "the merge gate must not gain a branch for the unit selection (L6 §13)",
    });
    const mergeGate = ["src/feedback/review-merge-gate.ts", "src/cli/pr-merge.ts"].map((f) =>
      join(root, f),
    );
    expect(mergeGate.every((f) => existsSync(f))).toBe(true);
    for (const file of mergeGate)
      expect(readFileSync(file, "utf8"), file).not.toMatch(
        /admitUnitRun|deriveUnitSelection|ci-unit-selection/,
      );
  });
});
