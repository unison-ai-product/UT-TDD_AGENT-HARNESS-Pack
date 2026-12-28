import {
  aggregateSuccessSteps,
  FAIL_FAST_IF_CLASSIFY,
  FAIL_FAST_NEEDS,
  githubExpression,
  harnessAggregateSteps,
  harnessLaneEvidenceSteps,
  harnessSelectionSteps,
  LINUX_FULL_REGRESSION_ENV,
  LINUX_UNIT_REPORT,
  UNIT_REPORT_ARGS,
  unitDoneSteps,
  unitReportUploadStep,
} from "./github-ci-windows-shard.ts";

const FULL = githubExpression("needs.classify.outputs.lane == 'full'");
export const EARLY_L6_COMPLETION_COMMAND = `node --input-type=module -e 'import { checkL6Completion } from "./src/doctor/process-quality.ts"; const result = checkL6Completion(process.cwd()); for (const message of result.messages) console.log(message); if (!result.ok) process.exitCode = 1;'`;
const DOC = githubExpression("needs.classify.outputs.lane == 'doc'");
const ALWAYS = githubExpression("always()");
const DOC_DOCTOR = "node src/cli.ts doctor --profile source-doc-lane";
const DB_REBUILD = "node src/cli.ts db rebuild --json";
const REGENERATE_CHECK = "node src/cli.ts regenerate --check";
const AGGREGATE_LEGS = [
  "classify",
  "harness-check-pr-discipline",
  "harness-check-static",
  "harness-check-linux",
  "harness-check-windows",
  "node-generation-linux",
  "node-generation-windows",
] as const;
const SOURCE_LINUX_JOB_IDS = [
  "classify",
  "harness-check-pr-discipline",
  "harness-check-static",
  "harness-check-linux",
] as const;

function canonicalPermissions(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
  );
}

/**
 * harness-check-static は `issues: read` (FR-081)、harness-check-pr-discipline は `statuses: write`
 * (`harness-policy` status の投稿、#2556 段 A) だけを足す。他の job は job 単位の permissions を持たない。
 */
function jobPermissionsValid(name: string, permissions: unknown): boolean {
  const expected =
    name === "harness-check-static"
      ? { contents: "read", issues: "read" }
      : name === "harness-check-pr-discipline"
        ? { contents: "read", statuses: "write" }
        : null;
  return (
    expected === null ||
    JSON.stringify(canonicalPermissions(permissions)) === JSON.stringify(expected)
  );
}

const step = (name: string, fields: Record<string, unknown>) => ({ name, ...fields });
const run = (name: string, command: string, condition?: string) =>
  step(name, { ...(condition ? { if: condition } : {}), run: command });

function sourcePrDisciplineSteps(common: readonly object[]): object[] {
  return [
    ...common,
    step("oracle baseline ratchet (required on every PR)", {
      if: githubExpression("github.event_name == 'pull_request'"),
      env: {
        ORACLE_RATCHET_EVENT_NAME: githubExpression("github.event_name"),
        ORACLE_RATCHET_MERGE_SHA: githubExpression("github.sha"),
      },
      run: "node dev/scripts/oracle-baseline-ratchet.mjs",
    }),
    step("branch-type guard (commitlint / poc / hotfix)", {
      env: {
        HEAD_REF: githubExpression("github.head_ref || github.ref_name"),
        BASE_REF: githubExpression("github.base_ref || 'main'"),
        PR_TITLE: githubExpression(
          "github.event_name == 'pull_request' && github.event.pull_request.title || ''",
        ),
        PR_BODY: githubExpression("github.event.pull_request.body || ''"),
      },
      run: `printf '%s\\n' "$PR_BODY" > .ut-tdd-pr-body.txt
node src/cli.ts github guard --head-ref "$HEAD_REF" --base-ref "$BASE_REF" --pr-title "$PR_TITLE" --pr-body-file .ut-tdd-pr-body.txt`,
    }),
    step("design-protection (実装 PR の設計書書き換え拒否、fail-close)", {
      if: githubExpression("github.event_name == 'pull_request'"),
      env: { BASE_SHA: `${githubExpression("github.sha")}^1` },
      run: `node src/cli.ts github design-protection --base "$BASE_SHA" --head "${githubExpression("github.sha")}"`,
    }),
    step("privacy scan (email の形、fail-close)", {
      env: {
        EVENT_NAME: githubExpression("github.event_name"),
        BASE_SHA: githubExpression("github.event.pull_request.base.sha"),
        HEAD_SHA: githubExpression("github.event.pull_request.head.sha"),
      },
      run: `node src/cli.ts privacy-scan check --mode tree --fail-close
if [ "$EVENT_NAME" = "pull_request" ]; then
  node src/cli.ts privacy-scan check --mode diff --base "$BASE_SHA" --head "$HEAD_SHA" --fail-close
fi`,
    }),
    step("harness-policy (段 A)", {
      if: githubExpression("github.event_name == 'pull_request'"),
      env: {
        GH_TOKEN: githubExpression("github.token"),
        BASE_SHA: `${githubExpression("github.sha")}^1`,
        PR_HEAD_SHA: githubExpression("github.event.pull_request.head.sha"),
        PR_NUMBER: githubExpression("github.event.pull_request.number"),
      },
      run: `node dev/scripts/harness-policy-stage-a.mjs --base "$BASE_SHA" --head "${githubExpression("github.sha")}" --pr "$PR_NUMBER" --pr-head-sha "$PR_HEAD_SHA"`,
    }),
    ...unitDoneSteps("harness-check-pr-discipline"),
  ];
}

function sourceStaticSteps(common: readonly object[]): object[] {
  return [
    ...common,
    run("l6-completion-early", EARLY_L6_COMPLETION_COMMAND, FULL),
    run("typecheck (tsc --noEmit)", "npm run typecheck", FULL),
    run(
      "doc lane checks (readability / rule-drift)",
      `npm run test:doc-lane -- ${UNIT_REPORT_ARGS}`,
      DOC,
    ),
    unitReportUploadStep("harness-check-static", LINUX_UNIT_REPORT),
    run("doc lane source doctor", DOC_DOCTOR, DOC),
    run("lint (biome)", "npm run lint"),
    step("autofix check (FR-084、読み取り専用・fail-close)", {
      env: {
        EVENT_NAME: githubExpression("github.event_name"),
        PR_BASE_SHA: githubExpression("github.event.pull_request.base.sha"),
        PUSH_BEFORE_SHA: githubExpression("github.event.before"),
      },
      run: `if [ "$EVENT_NAME" = "pull_request" ]; then
  AUTOFIX_BASE="$PR_BASE_SHA"
else
  AUTOFIX_BASE="$PUSH_BEFORE_SHA"
fi
node src/cli.ts autofix --check --base "$AUTOFIX_BASE"
`,
    }),
    run(
      "audit quality (gate findings)",
      "node src/cli.ts audit quality --include-tests --limit 20",
      FULL,
    ),
    step("roadmap check (FR-081)", {
      env: { GH_TOKEN: githubExpression("github.token") },
      run: "node src/cli.ts roadmap check",
    }),
    run("derived regenerate check (FR-080)", REGENERATE_CHECK),
    ...unitDoneSteps("harness-check-static", LINUX_UNIT_REPORT),
  ];
}

function sourceLinuxSteps(common: readonly object[]): object[] {
  return [
    ...common,
    run("db rebuild (deterministic projection)", DB_REBUILD, FULL),
    step("doctor (governance hard gates)", {
      if: FULL,
      env: {
        UT_TDD_DOCTOR_RESULT_FILE: `${githubExpression("runner.temp")}/ut-tdd-doctor-result.json`,
      },
      run: 'node src/cli.ts doctor --result-file "$UT_TDD_DOCTOR_RESULT_FILE"',
    }),
    step("test — 全回帰 (vitest run)", {
      if: FULL,
      env: LINUX_FULL_REGRESSION_ENV,
      run: `npm run test:vitest-snapshot -- --reporter=default ${UNIT_REPORT_ARGS}`,
    }),
    unitReportUploadStep("harness-check-linux", LINUX_UNIT_REPORT),
    run(
      "job summary (UT-TDD projection)",
      'node src/cli.ts github summary >> "$GITHUB_STEP_SUMMARY"',
      ALWAYS,
    ),
    ...harnessLaneEvidenceSteps("linux", "needs.classify.outputs.lane"),
    ...unitDoneSteps("harness-check-linux", LINUX_UNIT_REPORT),
    ...aggregateSuccessSteps({
      aggregate: "windows-lane",
      slot: "linux",
      evidenceFile: "lane-evidence.json",
      successFile: "lane-success.json",
      writeName: "write Linux harness lane aggregate success marker",
      uploadName: "upload Linux harness lane aggregate success marker",
    }),
  ];
}

export function sourceLinuxStepManifests(
  common: readonly object[],
  classifyFields: Record<string, unknown>,
): Record<string, readonly object[]> {
  return {
    classify: [
      ...common,
      step("classify changed files (doc lane vs full, fail-close)", classifyFields),
    ],
    "harness-check-pr-discipline": sourcePrDisciplineSteps(common),
    "harness-check-static": sourceStaticSteps(common),
    "harness-check-linux": sourceLinuxSteps(common),
  };
}

export interface SourceLinuxPolicyProblem {
  job: string;
  reason:
    | "missing_lane_producer"
    | "missing_runtime_leg"
    | "forbidden_lane_skip_step"
    | "forbidden_job_level_lane_skip"
    | "malformed_workflow_shape"
    | "missing_permission";
  detail: string;
}

const AGGREGATE_RESULT_KEYS = [
  "CLASSIFY_RESULT",
  "PR_DISCIPLINE_RESULT",
  "STATIC_RESULT",
  "LINUX_RESULT",
  "WINDOWS_RESULT",
  "NODE_GENERATION_LINUX_RESULT",
  "NODE_GENERATION_WINDOWS_RESULT",
] as const;
const AGGREGATE_RESULT_ENV = Object.fromEntries(
  AGGREGATE_LEGS.map((leg, index) => [
    AGGREGATE_RESULT_KEYS[index],
    githubExpression(`needs.${leg}.result`),
  ]),
);
const AGGREGATE_LANE_ENV = { CLASSIFY_LANE: githubExpression("needs.classify.outputs.lane") };

export const REQUIRED_AGGREGATE_COMMAND = [
  'test "$CLASSIFY_RESULT" = "success"',
  'test "$CLASSIFY_LANE" = "full" || test "$CLASSIFY_LANE" = "doc"',
  ...AGGREGATE_RESULT_KEYS.slice(1).map((key) => `test "$${key}" = "success"`),
].join("\n");

/** FR-080 (#2159): regenerate --check の job の結果だけを参照する集約の専用 step (L6 derived-regeneration §6.1)。 */
const REGENERATE_AGGREGATE_STEP = step("require derived regenerate check (FR-080)", {
  env: { REGEN_CHECK_RESULT: githubExpression("needs.harness-check-static.result") },
  run: 'test "$REGEN_CHECK_RESULT" = "success"',
});

export function sourceAggregateSteps(): object[] {
  return harnessAggregateSteps(REQUIRED_AGGREGATE_COMMAND).flatMap((step) =>
    (step as { name?: string }).name === "require harness and Node generation success"
      ? [
          { ...step, env: { ...AGGREGATE_RESULT_ENV, ...AGGREGATE_LANE_ENV } },
          REGENERATE_AGGREGATE_STEP,
        ]
      : [step],
  );
}

/** 集約 job の step の正しい列: 正準の列か、その末尾に fail-fast の summary・選択案の記録・結果の受け入れ (canary.13、#2072) を足した列。 */
export function sourceAggregateStepsMatch(
  steps: unknown,
  canonical: (value: unknown) => unknown,
  failClose: (value: unknown) => unknown,
): boolean {
  const base = sourceAggregateSteps();
  return [base, [...base, ...harnessSelectionSteps()]].some(
    (expected) =>
      JSON.stringify(canonical(failClose(steps))) === JSON.stringify(canonical(expected)),
  );
}

export function sourceRequiredSteps(
  jobs: Record<string, unknown>,
  validStep: (value: unknown) => boolean,
): Record<string, unknown>[] {
  return [...SOURCE_LINUX_JOB_IDS, "harness-check-windows"].flatMap((name) => {
    const value = jobs[name];
    const job =
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
    const steps = job?.steps;
    return Array.isArray(steps) && steps.every(validStep)
      ? (steps as Record<string, unknown>[])
      : [];
  });
}

function laneSkipProblems(
  name: string,
  steps: Record<string, unknown>[],
  input: Pick<
    SourceLinuxPolicyInput,
    "fullCondition" | "docCondition" | "matchesFullOnly" | "stepText"
  >,
): SourceLinuxPolicyProblem[] {
  const problems: SourceLinuxPolicyProblem[] = [];
  for (const step of steps) {
    const condition = step.if;
    if (typeof condition !== "string" || !condition.includes("classify.outputs.lane")) continue;
    const label = String(step.name ?? step.run ?? step.uses ?? "(unnamed step)");
    const text = input.stepText(step);
    if (condition !== input.fullCondition && condition !== input.docCondition) {
      problems.push({
        job: name,
        reason: "forbidden_lane_skip_step",
        detail: `jobs.${name} step "${label}" uses a non-canonical lane condition: ${condition}`,
      });
    } else if (condition === input.fullCondition && !input.matchesFullOnly(text)) {
      problems.push({
        job: name,
        reason: "forbidden_lane_skip_step",
        detail: `jobs.${name} step "${label}" is conditioned on lane=='full' but is not on the doc-lane skip allowlist`,
      });
    } else if (condition === input.docCondition && input.matchesFullOnly(text)) {
      problems.push({
        job: name,
        reason: "forbidden_lane_skip_step",
        detail: `jobs.${name} step "${label}" is a required full-lane check but is conditioned on lane=='doc'`,
      });
    }
  }
  if (
    steps.some(
      (step) => typeof step.if === "string" && step.if.includes("steps.classify.outputs.lane"),
    )
  ) {
    problems.push({
      job: name,
      reason: "forbidden_lane_skip_step",
      detail: `jobs.${name} must consume the classify job output, not reclassify through steps.classify`,
    });
  }
  return problems;
}

interface SourceLinuxPolicyInput {
  jobs: Record<string, unknown>;
  manifests: Record<string, readonly object[]>;
  fullCondition: string;
  docCondition: string;
  stepsOf: (job: unknown) => Record<string, unknown>[];
  failClose: (step: Record<string, unknown>) => boolean;
  semantic: (value: unknown) => unknown;
  matchesFullOnly: (text: string) => boolean;
  stepText: (step: Record<string, unknown>) => string;
}

/** 集約 job は GITHUB_TOKEN の権限を広げてはならない (job の permissions は workflow 全体の指定を置き換える)。 */
function aggregatePermissionProblems(jobs: Record<string, unknown>): SourceLinuxPolicyProblem[] {
  const aggregate = jobs["harness-check"];
  const hasPermissions =
    aggregate !== null &&
    typeof aggregate === "object" &&
    (aggregate as Record<string, unknown>).permissions !== undefined;
  return hasPermissions
    ? [
        {
          job: "harness-check",
          reason: "missing_permission",
          detail: "jobs.harness-check must not carry job-level permissions",
        },
      ]
    : [];
}

export function sourceLinuxPolicyProblems(
  input: SourceLinuxPolicyInput,
): SourceLinuxPolicyProblem[] {
  const problems: SourceLinuxPolicyProblem[] = [];
  const expectedJobs = [...AGGREGATE_LEGS, "harness-check"].sort();
  const actualJobs = Object.keys(input.jobs).sort();
  if (
    actualJobs.length !== expectedJobs.length ||
    actualJobs.some((job, index) => job !== expectedJobs[index])
  ) {
    problems.push({
      job: "harness-check",
      reason: "malformed_workflow_shape",
      detail: "source runtime jobs must equal the seven aggregate legs plus harness-check",
    });
  }
  for (const name of SOURCE_LINUX_JOB_IDS) {
    const rawJob = input.jobs[name];
    const job =
      rawJob !== null && typeof rawJob === "object" && !Array.isArray(rawJob)
        ? (rawJob as Record<string, unknown>)
        : null;
    // harness-check-static だけが job の permissions を持つ。FR-081 の `roadmap check` が親 Issue の
    // 存在を GITHUB_TOKEN で読むため `issues: read` を足す (PO 承認済み 2026-12-01)。他の権限は足さない。
    // harness-check-linux だけが、fail-fast の needs と if を組で任意に持てる (L6 ci-unit-selection §10.1)。
    const failFast = name === "harness-check-linux" && job?.if === FAIL_FAST_IF_CLASSIFY;
    const expectedKeys =
      name === "classify"
        ? ["runs-on", "outputs", "steps"]
        : name === "harness-check-static" || name === "harness-check-pr-discipline"
          ? ["runs-on", "needs", "permissions", "steps"]
          : failFast
            ? ["runs-on", "needs", "steps", "if"]
            : ["runs-on", "needs", "steps"];
    const permissionsValid = jobPermissionsValid(name, job?.permissions);
    const steps = input.stepsOf(job);
    if (!job) {
      problems.push({ job: name, reason: "missing_runtime_leg", detail: `jobs.${name}` });
      continue;
    }
    if (
      !Array.isArray(job.steps) ||
      !job.steps.every((step) => input.stepsOf({ steps: [step] }).length === 1)
    ) {
      problems.push({
        job: name,
        reason: "malformed_workflow_shape",
        detail: `jobs.${name}.steps must be an array of mappings`,
      });
    }
    if (job.if !== undefined && !failFast) {
      problems.push({
        job: name,
        reason: "forbidden_job_level_lane_skip",
        detail: `jobs.${name} must not carry a job-level if (lane classification must stay step-scoped, never skip the whole job)`,
      });
    }
    const outputs =
      job?.outputs !== null && typeof job?.outputs === "object" && !Array.isArray(job.outputs)
        ? (job.outputs as Record<string, unknown>)
        : null;
    const needs =
      typeof job?.needs === "string"
        ? [job.needs]
        : Array.isArray(job?.needs) && job.needs.every((need) => typeof need === "string")
          ? (job.needs as string[])
          : null;
    const jobKeys = job ? Object.keys(input.semantic(job) as Record<string, unknown>).sort() : [];
    const expectedSorted = [...expectedKeys].sort();
    const keysMatch =
      jobKeys.length === expectedSorted.length &&
      jobKeys.every((key, index) => key === expectedSorted[index]);
    const bindingValid =
      name === "classify"
        ? !!outputs &&
          Object.keys(outputs).length === 1 &&
          outputs.lane === ["$", "{{ steps.classify.outputs.lane }}"].join("")
        : failFast
          ? JSON.stringify(needs) === JSON.stringify(["classify", ...FAIL_FAST_NEEDS])
          : needs?.length === 1 && needs[0] === "classify";
    const manifestMatches =
      JSON.stringify(input.semantic(steps)) ===
      JSON.stringify(input.semantic(input.manifests[name]));
    const invalidJobShape =
      job["runs-on"] !== "ubuntu-latest" ||
      !keysMatch ||
      !bindingValid ||
      !permissionsValid ||
      steps.some((step) => !input.failClose(step));
    if (invalidJobShape) {
      problems.push({
        job: name,
        reason: name === "classify" ? "missing_lane_producer" : "missing_runtime_leg",
        detail: `jobs.${name} must match its fail-close Linux split manifest${name === "classify" ? " and bind outputs.lane to steps.classify.outputs.lane" : " and need exactly classify"}`,
      });
    }
    if (
      !keysMatch ||
      !bindingValid ||
      !steps.length ||
      steps.some((step) => !input.failClose(step)) ||
      !manifestMatches
    ) {
      problems.push({
        job: name,
        reason: "missing_runtime_leg",
        detail: `jobs.${name}.steps must exactly match the ordered canonical semantic manifest`,
      });
      if (name === "classify" && !manifestMatches)
        problems.push({
          job: name,
          reason: "missing_lane_producer",
          detail: `jobs.${name} requires the canonical classify producer`,
        });
    }
    if (name !== "classify") problems.push(...laneSkipProblems(name, steps, input));
  }
  problems.push(...aggregatePermissionProblems(input.jobs));
  return problems;
}
