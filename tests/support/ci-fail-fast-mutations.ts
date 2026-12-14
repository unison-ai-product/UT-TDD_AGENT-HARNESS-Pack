import {
  asArray,
  clone,
  ex,
  installGateMethod,
  installNeedsMethod,
  SUMMARY_TEXT,
} from "./ci-fail-fast-fixture.ts";
import { workflow as realWorkflow, type Workflow } from "./ci-job-split-fixture.ts";
import { HEAVY, LIGHT } from "./ci-unit-selection-fixture.ts";

/**
 * Green の機構 (heavy 単位の needs と if、集約の summary・shadow・受け入れの step) を除いた基準の workflow。
 * 正常例と変異は、止める機構が無い状態から組む。実 workflow が契約を満たすことは oracle 013・022・023 が判定する。
 */
export function baselineWorkflow(parsed: Workflow = realWorkflow): Workflow {
  const wf = clone(parsed);
  for (const h of HEAVY) {
    const job = wf.jobs[h];
    if (!job) continue;
    job.needs = asArray(job.needs).filter((n) => !(LIGHT as readonly string[]).includes(n));
    if (job.needs.length === 0) delete job.needs;
    delete job.if;
  }
  const aggregate = wf.jobs["harness-check"];
  if (aggregate?.steps)
    aggregate.steps = aggregate.steps.filter(
      (st) =>
        !/ci-unit-selection/.test(st.run ?? "") &&
        !(st.name ?? "").startsWith("summary (lightweight"),
    );
  return wf;
}
const workflow = baselineWorkflow();

// 013 の判定 (failFastViolations) の健全性のための、同じ挙動の別の綴りの正常例と、L7 の変異。

/** 同じ挙動を、別の綴りで実現する正常例 (方式を縛らないことの確認)。 */
export function equivalentMethods(): Record<string, Workflow> {
  const needs = installNeedsMethod(workflow);
  for (const h of HEAVY) {
    const job = needs.jobs[h];
    if (job) job.if = String(job.if).replace("!cancelled()", "always()");
  }
  const gate = installGateMethod(workflow);
  const gateJob = gate.jobs["lightweight-fail-fast-gate"] as unknown as { permissions?: unknown };
  delete gateJob.permissions;
  (gate as unknown as { permissions?: unknown }).permissions = {
    contents: "read",
    actions: "write",
  };
  // 大文字の 'FAILURE' (Actions の比較は大文字小文字を区別しない)
  const upper = installGateMethod(workflow);
  const upperStep = upper.jobs["lightweight-fail-fast-gate"]?.steps?.[0];
  if (upperStep) upperStep.if = String(upperStep.if).split("'failure'").join("'FAILURE'");
  // github-script で cancel API を呼ぶ
  const script = installGateMethod(workflow);
  const scriptStep = script.jobs["lightweight-fail-fast-gate"]?.steps?.[0];
  if (scriptStep) {
    delete scriptStep.run;
    scriptStep.uses = "actions/github-script@v7";
    (scriptStep as unknown as { with: unknown }).with = {
      script:
        "await github.rest.actions.cancelWorkflowRun({ owner: context.repo.owner, repo: context.repo.repo, run_id: context.runId });",
    };
  }
  // 状態関数 + operand を返す || (同じ条件の別の綴り)
  const operand = installGateMethod(workflow);
  const operandJob = operand.jobs["lightweight-fail-fast-gate"];
  if (operandJob) operandJob.if = ex("always() || false");
  // 正しい別表現: "$GITHUB_RUN_ID" と step の env
  const envRun = installGateMethod(workflow);
  const envStep = envRun.jobs["lightweight-fail-fast-gate"]?.steps?.[0];
  if (envStep) {
    envStep.run = 'gh run cancel "$TARGET_RUN"';
    (envStep as unknown as { env: unknown }).env = { TARGET_RUN: ex("github.run_id") };
  }
  const idEnv = installGateMethod(workflow);
  const idStep = idEnv.jobs["lightweight-fail-fast-gate"]?.steps?.[0];
  if (idStep) idStep.run = 'gh run cancel "$GITHUB_RUN_ID"';
  return {
    "gate method with a step env": envRun,
    "gate method with $GITHUB_RUN_ID": idEnv,
    "needs method with !cancelled()": needs,
    "gate method with workflow-level permissions": gate,
    "gate method with an upper-case 'FAILURE'": upper,
    "gate method with github-script": script,
    "gate method with an operand-returning ||": operand,
  };
}
export function failFastMutations(): Record<string, Workflow> {
  const out: Record<string, Workflow> = {};
  const needs = installNeedsMethod(workflow);
  const gate = installGateMethod(workflow);
  const nj = (mut: (jobs: Workflow["jobs"]) => void, base = needs) => {
    const c = clone(base);
    mut(c.jobs);
    return c;
  };
  out["needs: one heavy job is not held"] = nj((j) => {
    const job = j["node-generation-linux"];
    if (job) job.needs = ["classify"];
  });
  out["needs: push also stops heavy jobs"] = nj((j) => {
    const job = j["harness-check-linux"];
    if (job)
      job.if = ex(
        "!cancelled() && needs.harness-check-pr-discipline.result == 'success' && needs.harness-check-static.result == 'success'",
      );
  });
  out["needs: no always() so push skips"] = nj((j) => {
    const job = j["harness-check-windows"];
    if (job) job.if = String(job.if).replace("!cancelled() && ", "");
  });
  out["needs: held on one light only"] = nj((j) => {
    const job = j["harness-check-linux"];
    if (job)
      job.if = String(job.if).replace(" && needs.harness-check-static.result == 'success'", "");
  });
  out["gate: not always()"] = nj((j) => {
    const job = j["lightweight-fail-fast-gate"];
    if (job) job.if = ex("success()");
  }, gate);
  out["gate: cancels on push too"] = nj((j) => {
    const step = j["lightweight-fail-fast-gate"]?.steps?.[0];
    if (step)
      step.if = ex(
        "needs.harness-check-pr-discipline.result == 'failure' || needs.harness-check-static.result == 'failure'",
      );
  }, gate);
  out["gate: cancels when lightweight units succeed"] = nj((j) => {
    const step = j["lightweight-fail-fast-gate"]?.steps?.[0];
    if (step)
      step.if = ex(
        "github.event_name == 'pull_request' && needs.harness-check-pr-discipline.result == 'success' && needs.harness-check-static.result == 'success'",
      );
  }, gate);
  out["gate: waits for one light unit only"] = nj((j) => {
    const job = j["lightweight-fail-fast-gate"];
    if (job) job.needs = ["harness-check-static"];
  }, gate);
  out["gate: no actions: write"] = nj((j) => {
    const job = j["lightweight-fail-fast-gate"] as unknown as { permissions?: unknown };
    if (job) delete job.permissions;
  }, gate);
  out["needs: heavy jobs still run after a lightweight failure (|| true)"] = nj((j) => {
    for (const h of HEAVY) {
      const job = j[h];
      if (job) job.if = String(job.if).replace(" }}", " || true }}");
    }
  });
  out["gate: waits for a heavy unit before cancelling"] = nj((j) => {
    const job = j["lightweight-fail-fast-gate"];
    if (job) job.needs = [...LIGHT, "node-generation-linux"];
  }, gate);
  out["gate: the cancel command is never reached (if false; then)"] = nj((j) => {
    const step = j["lightweight-fail-fast-gate"]?.steps?.[0];
    if (step) step.run = `if false; then\n  gh run cancel ${ex("github.run_id")}\nfi`;
  }, gate);
  out["gate: github-script cancels another run (the id only starts with this run id)"] = nj((j) => {
    const step = j["lightweight-fail-fast-gate"]?.steps?.[0];
    if (step) {
      delete step.run;
      step.uses = "actions/github-script@v7";
      (step as unknown as { with: unknown }).with = {
        script:
          "await github.rest.actions.cancelWorkflowRun({ owner: context.repo.owner, repo: context.repo.repo, run_id: context.runId * 10 + 6 });",
      };
    }
  }, gate);
  out["gate: github-script only mentions the cancel API in a comment"] = nj((j) => {
    const step = j["lightweight-fail-fast-gate"]?.steps?.[0];
    if (step) {
      delete step.run;
      step.uses = "actions/github-script@v7";
      (step as unknown as { with: unknown }).with = {
        script: "// cancelWorkflowRun context.runId",
      };
    }
  }, gate);
  out["gate: the status function is only inside a string literal"] = nj((j) => {
    const job = j["lightweight-fail-fast-gate"];
    if (job) job.if = ex("github.event_name == 'pull_request' && 'always()' != ''");
  }, gate);
  out["gate: skips when a light unit was skipped"] = nj((j) => {
    const job = j["lightweight-fail-fast-gate"];
    if (job) job.if = ex("always() && needs.harness-check-static.result != 'skipped'");
  }, gate);
  out["aggregate summary step never runs (if: false)"] = nj((j) => {
    const st = j["harness-check"]?.steps?.find((x) => x.name === "summary");
    if (st) (st as unknown as { if: unknown }).if = false;
  });
  out["aggregate summary step has no always() after the failing require step"] = nj((j) => {
    const st = j["harness-check"]?.steps?.find((x) => x.name === "summary");
    if (st) delete st.if;
  });
  out["gate: waits transitively for a heavy unit (gate -> wait-heavy -> heavy)"] = nj((j) => {
    (j as Record<string, unknown>)["wait-heavy"] = { needs: ["node-generation-linux"], steps: [] };
    const job = j["lightweight-fail-fast-gate"];
    if (job) job.needs = [...LIGHT, "wait-heavy"];
  }, gate);
  out["gate: the command is preceded by a failing line under bash -e"] = nj((j) => {
    const step = j["lightweight-fail-fast-gate"]?.steps?.[0];
    if (step) step.run = `false\ngh run cancel ${ex("github.run_id")}`;
  }, gate);
  out["gate: cancels another run (the id only starts with this run id)"] = nj((j) => {
    const step = j["lightweight-fail-fast-gate"]?.steps?.[0];
    if (step) step.run = "gh run cancel 123456";
  }, gate);
  out["aggregate: summary is written only under if false; then"] = nj((j) => {
    const st = j["harness-check"]?.steps?.find((x) => x.name === "summary");
    if (st) st.run = `if false; then\n  echo "${SUMMARY_TEXT}" >> "$GITHUB_STEP_SUMMARY"\nfi`;
  });
  out["aggregate: the require step is renamed and summary has no always()"] = nj((j) => {
    const steps = j["harness-check"]?.steps ?? [];
    const req = steps.find((x) => (x.run ?? "").includes("PR_DISCIPLINE_RESULT"));
    if (req) req.name = "gate";
    const st = steps.find((x) => x.name === "summary");
    if (st) delete st.if;
  });
  out["gate: never cancels (&& false)"] = nj((j) => {
    const step = j["lightweight-fail-fast-gate"]?.steps?.[0];
    if (step) step.if = String(step.if).replace(" }}", " && false }}");
  }, gate);
  out["needs: heavy job has a boolean if: false"] = nj((j) => {
    const job = j["harness-check-linux"] as unknown as { if: unknown };
    job.if = false;
  });
  out["needs: push skips heavy jobs only when static failed"] = nj((j) => {
    const job = j["harness-check-windows"];
    if (job)
      job.if = ex(
        "!cancelled() && !(github.event_name == 'push' && needs.harness-check-static.result == 'failure') && (github.event_name != 'pull_request' || (needs.harness-check-pr-discipline.result == 'success' && needs.harness-check-static.result == 'success'))",
      );
  });
  out["gate: a heavy job waits on one light only and skips"] = nj((j) => {
    const job = j["harness-check-linux"];
    if (job) {
      job.needs = ["classify", "harness-check-static"];
      job.if = ex("needs.harness-check-static.result == 'success'");
    }
  }, gate);
  out["gate: the cancel step only echoes the command"] = nj((j) => {
    const step = j["lightweight-fail-fast-gate"]?.steps?.[0];
    if (step) step.run = `echo gh run cancel ${ex("github.run_id")}`;
  }, gate);
  out["gate: a failing step precedes the cancel step"] = nj((j) => {
    j["lightweight-fail-fast-gate"]?.steps?.unshift({ name: "fail", run: "exit 1" });
  }, gate);
  out["aggregate summary text is only in the step name"] = nj((j) => {
    const steps = j["harness-check"]?.steps;
    if (steps) {
      const i = steps.findIndex((st) => st.name === "summary");
      steps[i] = { name: SUMMARY_TEXT, run: "echo done" };
    }
  });
  const failFastTrue = clone(needs);
  (
    failFastTrue.jobs["harness-check-windows"] as unknown as { strategy: { "fail-fast": boolean } }
  ).strategy["fail-fast"] = true;
  out["windows strategy fail-fast: true"] = failFastTrue;
  const shard = clone(needs);
  (
    shard.jobs["harness-check-windows"] as unknown as { strategy: { matrix: { shard: string[] } } }
  ).strategy.matrix.shard = ["1/2", "2/2"];
  out["windows matrix.shard changed"] = shard;
  const noSummary = clone(needs);
  const agg = noSummary.jobs["harness-check"];
  if (agg?.steps) agg.steps = agg.steps.filter((s) => s.name !== "summary");
  out["aggregate summary does not say the cancel reason"] = noSummary;
  return out;
}
