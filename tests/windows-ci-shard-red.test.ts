import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  aggregateHarnessResultsPass,
  analyzeGithubCiPolicy,
  type GithubWorkflowDoc,
} from "../src/lint/github-ci-policy.ts";

// Issue #1063: Windows leg の vitest 3 shard 契約 (function-spec.md「Windows leg の vitest 3 shard 契約」)。
// 各 oracle は「契約に沿った 3 shard workflow (COMPLIANT)」に変異を 1 つだけ足し、
// 変異が policy の判定を変えること (COMPLIANT に無い violation が増えること) を 1 条件として確かめる。

type Step = Record<string, unknown> & { name?: string; run?: string; if?: string };
type Job = Record<string, unknown> & { steps?: Step[]; strategy?: Record<string, unknown> };
type Workflow = { jobs: Record<string, Job> };

const WINDOWS = "harness-check-windows";
const TEST_STEP = "test — Windows full 回帰 (vitest run, windows leg)";
const EXPR_OPEN = "$" + "{{ ";
const EXPR_CLOSE = " }}";
const SHARD_ARGUMENT = `--shard=${EXPR_OPEN}matrix.shard${EXPR_CLOSE}`;
const SOURCE = readFileSync(".github/workflows/harness-check.yml", "utf8");

function baseWorkflow(): Workflow {
  return parseYaml(SOURCE) as Workflow;
}

function job(workflow: Workflow, name: string): Job {
  const found = workflow.jobs[name];
  if (!found) throw new Error(`fixture must contain job ${name}`);
  return found;
}

function testStep(workflow: Workflow): Step {
  const step = job(workflow, WINDOWS).steps?.find((candidate) => candidate.name === TEST_STEP);
  if (!step) throw new Error("fixture must contain the Windows test step");
  return step;
}

function compliantWorkflow(): Workflow {
  const workflow = baseWorkflow();
  job(workflow, WINDOWS).strategy = {
    "fail-fast": false,
    matrix: { shard: ["1/3", "2/3", "3/3"] },
  };
  return workflow;
}

function changeTestCommand(workflow: Workflow, previous: string, replacement: string): void {
  const step = testStep(workflow);
  if (!step.run?.includes(previous)) throw new Error(`fixture must contain ${previous}`);
  step.run = step.run.replace(previous, replacement);
}

function mutated(mutator: (workflow: Workflow) => unknown): Workflow {
  const workflow = compliantWorkflow();
  mutator(workflow);
  return workflow;
}

function doc(workflow: Workflow): GithubWorkflowDoc {
  return {
    file: ".github/workflows/harness-check.yml",
    content: stringifyYaml(workflow),
    profile: "source",
    role: "runtime",
  };
}

interface Finding {
  reason: string;
  detail: string;
}

function findings(workflow: Workflow): Finding[] {
  return analyzeGithubCiPolicy([doc(workflow)]).violations.map(({ reason, detail }) => ({
    reason,
    detail,
  }));
}

const key = (finding: Finding): string => `${finding.reason}|${finding.detail}`;

/** 変異だけが増やした violation (COMPLIANT に既にある violation は数えない)。 */
function addedBy(workflow: Workflow): Finding[] {
  const known = new Set(findings(compliantWorkflow()).map(key));
  return findings(workflow).filter((finding) => !known.has(key(finding)));
}

function addedReasons(workflow: Workflow): string[] {
  return addedBy(workflow).map((finding) => finding.reason);
}

function strategyOf(workflow: Workflow): Record<string, unknown> {
  const strategy = job(workflow, WINDOWS).strategy;
  if (!strategy) throw new Error("COMPLIANT must carry a strategy");
  return strategy;
}

function matrixOf(workflow: Workflow): Record<string, unknown> {
  return strategyOf(workflow).matrix as Record<string, unknown>;
}

type Mutant = readonly [label: string, mutator: (workflow: Workflow) => unknown];

// policy が strategy / --shard を照合するので、変異は判定を変える。
function redMutants(id: string, mutants: readonly Mutant[]): void {
  for (const [label, mutator] of mutants) {
    it(`${id}: rejects ${label}`, () => {
      expect(addedBy(mutated(mutator)).length).toBeGreaterThan(0);
    });
  }
}

describe("Issue #1063 Windows leg 3 shard contract (登録 + Red)", () => {
  it("CANDIDATE-U-CISHARD-001: accepts the exact 3 shard matrix workflow", () => {
    expect(findings(compliantWorkflow())).toEqual([]);
  });

  redMutants("CANDIDATE-U-CISHARD-001", [
    ["2 shards", (w) => (matrixOf(w).shard = ["1/3", "2/3"])],
    ["4 shards", (w) => (matrixOf(w).shard = ["1/3", "2/3", "3/3", "4/3"])],
    ["2/4 instead of 2/3", (w) => (matrixOf(w).shard = ["1/3", "2/4", "3/3"])],
    ["reordered shards", (w) => (matrixOf(w).shard = ["3/3", "2/3", "1/3"])],
    ["matrix include", (w) => (matrixOf(w).include = [{ shard: "4/3" }])],
    ["matrix exclude", (w) => (matrixOf(w).exclude = [{ shard: "2/3" }])],
    [
      "dynamic matrix (fromJSON)",
      (w) => (matrixOf(w).shard = `${EXPR_OPEN}fromJSON(needs.plan.outputs.shards)${EXPR_CLOSE}`),
    ],
  ]);

  redMutants("CANDIDATE-U-CISHARD-002", [
    ["fail-fast true", (w) => (strategyOf(w)["fail-fast"] = true)],
    ["fail-fast removed", (w) => delete strategyOf(w)["fail-fast"]],
  ]);

  // 002 のうち、今日すでに成り立つ skip 禁止は対照 (it) として固定する。
  it("CANDIDATE-U-CISHARD-002: keeps rejecting a job-level if on the Windows leg", () => {
    const reasons = addedReasons(mutated((w) => (job(w, WINDOWS).if = "github.ref == 'main'")));
    expect(reasons).toContain("forbidden_job_level_lane_skip");
  });

  it("CANDIDATE-U-CISHARD-002: heavy jobs use !cancelled() (not always()) so a superseded run releases its concurrency group", () => {
    const heavy = [
      "harness-check-linux",
      "harness-check-windows",
      "node-generation-linux",
      "node-generation-windows",
    ];
    for (const name of heavy) {
      expect(String(job(compliantWorkflow(), name).if)).toContain("!cancelled() && ");
      expect(String(job(compliantWorkflow(), name).if)).not.toContain("always()");
    }
    // 集約 job は always() を保ち、手動 cancel の run も Red で終わる。
    expect(String(job(compliantWorkflow(), "harness-check").if)).toContain("always()");
    // 旧表記 (always() &&) は、重い単位では受け入れない。
    for (const name of heavy) {
      const reasons = addedReasons(
        mutated((w) => {
          const target = job(w, name);
          target.if = String(target.if).replace("!cancelled() && ", "always() && ");
        }),
      );
      expect(reasons.length, name).toBeGreaterThan(0);
    }
  });

  it("CANDIDATE-U-CISHARD-002: keeps rejecting a shard-conditional skip on the test step", () => {
    const reasons = addedReasons(
      mutated((w) => {
        testStep(w).if =
          `${EXPR_OPEN}steps.classify.outputs.lane == 'full' && matrix.shard != '2/3'${EXPR_CLOSE}`;
      }),
    );
    expect(reasons).toContain("forbidden_lane_skip_step");
  });

  it("CANDIDATE-U-CISHARD-002: keeps rejecting continue-on-error on the Windows leg", () => {
    const added = addedBy(mutated((w) => (job(w, WINDOWS)["continue-on-error"] = true)));
    expect(added.length).toBeGreaterThan(0);
  });

  redMutants("CANDIDATE-U-CISHARD-003", [
    ["test step without --shard", (w) => changeTestCommand(w, SHARD_ARGUMENT, "")],
    ["fixed --shard=1/3", (w) => changeTestCommand(w, SHARD_ARGUMENT, "--shard=1/3")],
    ["--shard with a space separator", (w) => changeTestCommand(w, "--shard=", "--shard ")],
  ]);

  it("CANDIDATE-U-CISHARD-003: keeps rejecting raw vitest in place of the sealed runner", () => {
    const added = addedBy(
      mutated((w) => changeTestCommand(w, "npm run test:windows --", "npx vitest run")),
    );
    expect(added.length).toBeGreaterThan(0);
  });

  redMutants("CANDIDATE-U-CISHARD-004", [
    [
      "an extra key (timeout-minutes) on the Windows leg",
      (w) => (job(w, WINDOWS)["timeout-minutes"] = 60),
    ],
  ]);

  for (const other of ["harness-check-linux", "node-generation-linux", "node-generation-windows"]) {
    it(`CANDIDATE-U-CISHARD-004: keeps rejecting a strategy on ${other}`, () => {
      const added = addedBy(
        mutated((w) => (job(w, other).strategy = { matrix: { shard: ["1/3", "2/3", "3/3"] } })),
      );
      expect(
        added.some(
          (finding) => finding.reason === "missing_runtime_leg" && finding.detail.includes(other),
        ),
      ).toBe(true);
    });
  }

  it("U-CISHARD-010: rejects a shard argument on the Linux regression step", () => {
    const workflow = mutated((candidate) => {
      const step = job(candidate, "harness-check-linux").steps?.find(
        (entry) => entry.name === "test — 全回帰 (vitest run)",
      );
      // #2179 (G2): Linux の全回帰は JSON 報告の引数を持つ。そこへ shard の引数を足す変異にする。
      if (
        !step?.run?.startsWith("npm run test:vitest-snapshot -- --reporter=default --reporter=json")
      )
        throw new Error("fixture must contain the Linux test step");
      step.run = `${step.run} --shard=1/3`;
    });
    expect(
      addedBy(workflow).some(
        ({ reason, detail }) =>
          reason === "missing_runtime_leg" && detail.includes("harness-check-linux"),
      ),
    ).toBe(true);
  });

  it("requires the Windows evidence upload on every full shard", () => {
    const workflow = mutated((candidate) => {
      const windows = job(candidate, WINDOWS);
      windows.steps = windows.steps?.filter(({ name }) => name !== "upload Windows shard evidence");
    });
    expect(addedReasons(workflow)).toContain("missing_runtime_leg");
  });

  it("requires the aggregate to download shard evidence before admission", () => {
    const workflow = mutated((candidate) => {
      const steps = job(candidate, "harness-check").steps ?? [];
      const download = steps.findIndex(({ name }) => name === "download Windows shard evidence");
      if (download < 0) throw new Error("fixture must contain the Windows evidence download");
      steps.push(...steps.splice(download, 1));
    });
    expect(addedReasons(workflow)).toContain("missing_aggregate_result_guard");
  });

  describe("CANDIDATE-U-CISHARD-005: aggregate keeps requiring every runtime leg", () => {
    const windowsGuard = 'test "$WINDOWS_RESULT" = "success"';
    const aggregateRun = (w: Workflow): Step => {
      const step = job(w, "harness-check").steps?.find((candidate) => candidate.run);
      if (!step) throw new Error("aggregate must carry a run step");
      return step;
    };

    function mutateWindowsGuard(replacement: string): Workflow {
      return mutated((w) => {
        const step = aggregateRun(w);
        const run = String(step.run);
        if (!run.includes(windowsGuard))
          throw new Error("fixture must contain the Windows result guard");
        step.run = run.replace(windowsGuard, replacement);
        if (step.run === run) throw new Error("mutation must change the Windows result guard");
      });
    }

    it("CANDIDATE-U-CISHARD-005: rejects an aggregate without the Windows result guard", () => {
      const reasons = addedReasons(mutateWindowsGuard(""));
      expect(reasons).toContain("missing_aggregate_result_guard");
    });

    it("CANDIDATE-U-CISHARD-005: rejects an aggregate that relaxes success to != failure", () => {
      const reasons = addedReasons(mutateWindowsGuard('test "$WINDOWS_RESULT" != "failure"'));
      expect(reasons).toContain("missing_aggregate_result_guard");
    });

    it("CANDIDATE-U-CISHARD-005: rejects an aggregate without always()", () => {
      const reasons = addedReasons(mutated((w) => delete job(w, "harness-check").if));
      expect(reasons).toContain("missing_aggregate_always");
    });

    it("CANDIDATE-U-CISHARD-005: rejects an aggregate that stops needing the Windows leg", () => {
      const reasons = addedReasons(
        mutated((w) => {
          const aggregate = job(w, "harness-check");
          aggregate.needs = (aggregate.needs as string[]).filter((need) => need !== WINDOWS);
        }),
      );
      expect(reasons).toContain("invalid_aggregate_needs");
    });

    const successfulHarnessResults = {
      classify: "success",
      "harness-check-pr-discipline": "success",
      "harness-check-static": "success",
      "harness-check-linux": "success",
    };

    it("CANDIDATE-U-CISHARD-005: passes when all harness jobs succeed", () => {
      expect(
        aggregateHarnessResultsPass({ ...successfulHarnessResults, [WINDOWS]: "success" }),
      ).toBe(true);
    });

    it.each([
      "failure",
      "cancelled",
      "skipped",
      undefined,
    ])("CANDIDATE-U-CISHARD-005: does not pass when the Windows matrix result is %s", (windowsResult) => {
      const results = {
        ...successfulHarnessResults,
        ...(windowsResult === undefined ? {} : { [WINDOWS]: windowsResult }),
      };
      expect(aggregateHarnessResultsPass(results)).toBe(false);
    });
  });
});

// #2321 / #2363 (L6 ci-unit-selection-design-lane §2, CANDIDATE-U-CISPLIT-029):
// Windows の 2 job は harness-check-linux の全回帰 success の後にだけ起動する。
describe("CANDIDATE-U-CISPLIT-029: Windows jobs start only after the Linux regression succeeds", () => {
  const STAGED = [WINDOWS, "node-generation-windows"] as const;
  const PREREQUISITES = [
    "harness-check-pr-discipline",
    "harness-check-static",
    "harness-check-linux",
  ] as const;

  function needsOf(workflow: Workflow, name: string): string[] {
    return [...((job(workflow, name).needs as string[] | undefined) ?? [])];
  }

  // if 式を、各 needs の result と event を与えて評価する (Windows job が起動するか)。
  function starts(
    name: string,
    results: Record<string, string>,
    event: "pull_request" | "push" | "workflow_dispatch" | "schedule",
    workflow: Workflow = compliantWorkflow(),
  ): boolean {
    const expression = String(job(workflow, name).if)
      .replace(/^\$\{\{\s*|\s*\}\}$/g, "")
      .replace(/!cancelled\(\)/g, "true")
      .replace(/always\(\)/g, "true")
      .replace(/needs\.([\w-]+)\.result/g, (_m, id: string) =>
        JSON.stringify(results[id] ?? "skipped"),
      )
      .replace(/github\.event_name/g, JSON.stringify(event));
    return new Function(`return (${expression});`)() as boolean;
  }

  const allSuccess = Object.fromEntries(PREREQUISITES.map((id) => [id, "success"]));

  it.each(
    STAGED,
  )("%s needs all three prerequisites and the compliant workflow has no findings", (name) => {
    expect(needsOf(compliantWorkflow(), name).sort()).toEqual([...PREREQUISITES].sort());
    expect(findings(compliantWorkflow())).toEqual([]);
  });

  it.each(STAGED)("%s keeps !cancelled() and never uses always()", (name) => {
    const expression = String(job(compliantWorkflow(), name).if);
    expect(expression).toContain("!cancelled() && ");
    expect(expression).not.toContain("always()");
    expect(expression).toContain("needs.harness-check-linux.result == 'success'");
  });

  it.each(STAGED)("%s on pull_request starts only when all three prerequisites succeed", (name) => {
    expect(starts(name, allSuccess, "pull_request"), `${name} all success`).toBe(true);
    for (const id of PREREQUISITES) {
      for (const result of ["failure", "cancelled", "skipped"]) {
        expect(
          starts(name, { ...allSuccess, [id]: result }, "pull_request"),
          `${name} pull_request ${id}=${result}`,
        ).toBe(false);
      }
    }
  });

  it.each(
    STAGED,
  )("%s on push / workflow_dispatch / schedule starts regardless (AC-077 (g))", (name) => {
    for (const event of ["push", "workflow_dispatch", "schedule"] as const) {
      expect(starts(name, allSuccess, event), `${name} ${event} all success`).toBe(true);
      for (const id of PREREQUISITES) {
        for (const result of ["failure", "cancelled", "skipped"]) {
          expect(
            starts(name, { ...allSuccess, [id]: result }, event),
            `${name} ${event} ${id}=${result}`,
          ).toBe(true);
        }
      }
    }
  });

  it.each(STAGED)("%s: rejects removing the non-PR exemption from the if", (name) => {
    expect(
      addedBy(
        mutated((w) => {
          const target = job(w, name);
          target.if = String(target.if).replace("github.event_name != 'pull_request' || (", "(");
        }),
      ).length,
    ).toBeGreaterThan(0);
  });

  it.each(STAGED)("%s: rejects removing harness-check-linux from needs", (name) => {
    expect(
      addedBy(
        mutated((w) => {
          job(w, name).needs = needsOf(w, name).filter((id) => id !== "harness-check-linux");
        }),
      ).length,
    ).toBeGreaterThan(0);
  });

  it.each(STAGED)("%s: rejects dropping the Linux result from the if", (name) => {
    expect(
      addedBy(
        mutated((w) => {
          const target = job(w, name);
          target.if = String(target.if).replace(
            "needs.harness-check-linux.result == 'success' && ",
            "",
          );
        }),
      ).length,
    ).toBeGreaterThan(0);
  });

  it.each(
    STAGED,
  )("%s: rejects a push-event bypass of the light prerequisites (CANDIDATE-U-CISPLIT-029)", (name) => {
    expect(
      addedBy(
        mutated((w) => {
          job(w, name).if =
            `${EXPR_OPEN}!cancelled() && needs.harness-check-linux.result == 'success' && (github.event_name != 'pull_request' || (needs.harness-check-pr-discipline.result == 'success' && needs.harness-check-static.result == 'success'))${EXPR_CLOSE}`;
        }),
      ).length,
    ).toBeGreaterThan(0);
  });

  it.each(
    STAGED,
  )("%s: rejects a job lacking the required needs/if (CANDIDATE-U-CISPLIT-031)", (name) => {
    const removers: Array<(w: Workflow) => void> = [
      (w) => {
        delete job(w, name).needs;
        delete job(w, name).if;
      },
      (w) => {
        delete job(w, name).if;
      },
      (w) => {
        delete job(w, name).needs;
      },
    ];
    for (const remove of removers) expect(addedBy(mutated(remove)).length).toBeGreaterThan(0);
  });

  it.each(STAGED)("%s: rejects an unconditional always() bypass", (name) => {
    expect(
      addedBy(mutated((w) => (job(w, name).if = `${EXPR_OPEN}always()${EXPR_CLOSE}`))).length,
    ).toBeGreaterThan(0);
  });
});
