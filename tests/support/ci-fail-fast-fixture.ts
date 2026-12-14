import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conditionHolds } from "./ci-expression.ts";
import { bashExecutable } from "./ci-job-split-aggregate.ts";
import type { Workflow } from "./ci-job-split-fixture.ts";
import { HEAVY, LIGHT, UNITS } from "./ci-unit-selection-fixture.ts";

// ---- 013: fail-fast の構造 ----
const GATE_JOB_IDS = new Set(["classify", ...UNITS, "harness-check"]);
export const ex = (expression: string): string => ["$", "{{ ", expression, " }}"].join("");
export const asArray = (needs: string[] | string | undefined): string[] =>
  Array.isArray(needs) ? needs : needs ? [needs] : [];
export const SUMMARY_TEXT = "軽量単位の失敗による cancel";

type JobLike = {
  needs?: string[] | string;
  if?: unknown;
  env?: Record<string, unknown>;
  steps?: StepJob[];
  permissions?: unknown;
};
const CANCEL = /cancelWorkflowRun|gh run cancel|actions[/]cancel/;
type StepJob = {
  name?: string;
  if?: unknown;
  run?: string;
  uses?: string;
  with?: unknown;
  env?: Record<string, unknown>;
  "continue-on-error"?: unknown;
};
type ExecInfo = { status: number; calls: string[][]; summary: string };
/** 外部 command (node など) は実行せず成功を返す関数に置換し、shell の制御フロー (exit・if・&&・||) は実際に評価する。 */
const EXTERNAL_STUBS = ["node", "npm", "npx", "bun", "git"]
  .map(
    (n) => `${n}() { return 0; }
`,
  )
  .join("");
const RUN_ID = "12345";
const execCache = new Map<string, ExecInfo>();
/** `${{ ... }}` を、評価対象の run の値に束縛する (needs の結果、event、run id)。 */
function bindValue(text: string, event: string, known: Record<string, string>): string {
  return text.replace(/[$][{][{] *([^}]*?) *[}][}]/g, (_m, e: string) => {
    if (e === "github.run_id") return RUN_ID;
    if (e === "github.event_name") return event;
    if (e === "needs.classify.outputs.lane") return "full";
    const m = /^needs[.]([A-Za-z0-9_-]+)[.]result$/.exec(e);
    if (m?.[1]) return known[m[1]] ?? "success";
    return "x";
  });
}
/**
 * step を実行した結果 (終了コード、gh の呼び出し、step summary の内容)。shell の step は実際に bash -e で実行し
 * (gh は stub、GITHUB_RUN_ID・GITHUB_STEP_SUMMARY・env を評価対象の run に束縛する)、制御フローを反映した終了結果を得る。
 * node / npm などの外部 command と uses の step は実行せず、成功とみなす (github-script の cancel だけ stub で実行する)。
 */
function execStep(
  parsed: Workflow,
  job: JobLike,
  st: StepJob,
  event: string,
  known: Record<string, string>,
): ExecInfo {
  const none: ExecInfo = { status: 0, calls: [], summary: "" };
  if ((st.uses ?? "").startsWith("actions/github-script")) {
    const script = String((st.with as { script?: unknown } | undefined)?.script ?? "");
    const wrapper = `const calls = [];
const github = { rest: { actions: { cancelWorkflowRun: async (a) => { calls.push(a); } } } };
const context = { runId: ${RUN_ID}, repo: { owner: "o", repo: "r" } };
(async () => {\n${script}\n})().then(() => console.log("CALLS:" + JSON.stringify(calls)));`;
    const key = JSON.stringify(["script", wrapper]);
    const cached = execCache.get(key);
    if (cached) return cached;
    const r = spawnSync(process.execPath, ["-e", wrapper], { encoding: "utf8" });
    // stub が受け取った呼び出しを構造化して読み、run_id をそのまま (完全一致で照合できる形で) 返す
    const line = (r.stdout ?? "").split(/\r?\n/).find((l) => l.startsWith("CALLS:"));
    let received: { run_id?: unknown }[] = [];
    try {
      received = line ? (JSON.parse(line.slice("CALLS:".length)) as { run_id?: unknown }[]) : [];
    } catch {
      received = [];
    }
    const info = {
      status: r.status ?? 1,
      calls: received.map((a) => ["run", "cancel", String(a.run_id)]),
      summary: "",
    };
    execCache.set(key, info);
    return info;
  }
  if (!st.run || st.uses) return none;
  const env = Object.fromEntries(
    Object.entries({
      ...((parsed as unknown as { env?: Record<string, unknown> }).env ?? {}),
      ...(job.env ?? {}),
      ...(st.env ?? {}),
    }).map(([k, v]) => [k, bindValue(String(v), event, known)]),
  );
  const key = JSON.stringify([st.run, env, event, known]);
  const cached = execCache.get(key);
  if (cached) return cached;
  const dir = mkdtempSync(join(tmpdir(), "ffx-"));
  const summaryPath = join(dir, "summary.md");
  writeFileSync(summaryPath, "");
  const script = `${EXTERNAL_STUBS}gh() { printf 'GH'; for a in "$@"; do printf '\t%s' "$a"; done; printf '\n'; }\n${bindValue(st.run, event, known)}`;
  const r = spawnSync(
    bashExecutable,
    ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", script],
    {
      encoding: "utf8",
      env: { ...process.env, ...env, GITHUB_RUN_ID: RUN_ID, GITHUB_STEP_SUMMARY: summaryPath },
    },
  );
  const info: ExecInfo = {
    status: r.status ?? 1,
    calls: (r.stdout ?? "")
      .split(/\r?\n/)
      .filter((line) => line.startsWith("GH\t"))
      .map((line) => line.split("\t").slice(1)),
    summary: readFileSync(summaryPath, "utf8"),
  };
  rmSync(dir, { recursive: true, force: true });
  execCache.set(key, info);
  return info;
}
/** gh run cancel が、評価対象の run の ID を完全一致で受け取って呼ばれたか。 */
const cancelsThisRun = (info: ExecInfo) =>
  info.calls.some(
    (c) =>
      c[0] === "run" &&
      c[1] === "cancel" &&
      c[2] === RUN_ID &&
      c.slice(3).every((a) => a.startsWith("--")),
  );

function jobRuns(
  job: JobLike | undefined,
  event: string,
  results: Record<string, string>,
): boolean {
  if (!job) return false;
  const needs = asArray(job.needs);
  // needs が全部完了するまで起動しない。未知の needs (classify など) は success とみなす。
  if (needs.some((n) => results[n] === "pending")) return false;
  const known = Object.fromEntries(needs.map((n) => [n, results[n] ?? "success"]));
  return conditionHolds(job.if, { event, needs: known, scope: needs });
}
/**
 * 先行の step の実行結果 (終了コード) と各 step の `if` を順に評価して、target の step に到達したときの実行結果を返す
 * (到達しなければ null)。
 */
function stepOutcome(
  parsed: Workflow,
  jobId: string,
  target: unknown,
  event: string,
  results: Record<string, string>,
): ExecInfo | null {
  const job = parsed.jobs[jobId] as JobLike | undefined;
  if (!job || !jobRuns(job, event, results)) return null;
  const needs = asArray(job.needs);
  const known = Object.fromEntries(needs.map((n) => [n, results[n] ?? "success"]));
  let stepOk = true;
  for (const st of job.steps ?? []) {
    const runs = conditionHolds(st.if, { event, needs: known, scope: needs, stepOk }, "step");
    if (st === target) return runs ? execStep(parsed, job, st, event, known) : null;
    if (
      runs &&
      st["continue-on-error"] !== true &&
      execStep(parsed, job, st, event, known).status !== 0
    )
      stepOk = false;
  }
  return null;
}
const stepReached = (
  parsed: Workflow,
  jobId: string,
  target: unknown,
  event: string,
  results: Record<string, string>,
) => stepOutcome(parsed, jobId, target, event, results) !== null;
function cancelRuns(parsed: Workflow, event: string, results: Record<string, string>): boolean {
  return Object.entries(parsed.jobs).some(([id, raw]) => {
    if (GATE_JOB_IDS.has(id)) return false;
    return ((raw as JobLike).steps ?? []).some((st) => {
      const outcome = stepOutcome(parsed, id, st, event, results);
      return outcome !== null && cancelsThisRun(outcome);
    });
  });
}
/** needs の推移的な依存先。 */
function needsClosure(jobs: Workflow["jobs"], id: string, seen = new Set<string>()): Set<string> {
  for (const n of asArray((jobs[id] as JobLike | undefined)?.needs))
    if (!seen.has(n)) {
      seen.add(n);
      needsClosure(jobs, n, seen);
    }
  return seen;
}
function canCancel(parsed: Workflow): boolean {
  const workflowPermissions = (parsed as unknown as { permissions?: unknown }).permissions;
  return Object.entries(parsed.jobs).every(([id, raw]) => {
    const job = raw as JobLike;
    if (
      GATE_JOB_IDS.has(id) ||
      !(job.steps ?? []).some((st) => CANCEL.test(`${st.run ?? ""} ${st.uses ?? ""}`))
    )
      return true;
    const perms = (job.permissions ?? workflowPermissions) as
      | string
      | { actions?: string }
      | undefined;
    return perms === "write-all" || (typeof perms === "object" && perms?.actions === "write");
  });
}

/** (event, 軽量 2 単位の結果) ごとの期待。契約 1・3・4 と「軽量 2 つがそろうまで止めない」。 */
const SCENARIOS: { event: string; pr: string; st: string; stop: boolean | "wait" }[] = [
  { event: "pull_request", pr: "success", st: "success", stop: false },
  { event: "pull_request", pr: "failure", st: "success", stop: true },
  { event: "pull_request", pr: "success", st: "failure", stop: true },
  { event: "pull_request", pr: "failure", st: "failure", stop: true },
  ...[
    ["failure", "skipped"],
    ["skipped", "failure"],
    ["failure", "cancelled"],
    ["cancelled", "failure"],
  ].map(([pr, st]) => ({
    event: "pull_request",
    pr: pr as string,
    st: st as string,
    stop: true as const,
  })),
  ...[
    ["failure", "pending"],
    ["pending", "failure"],
    ["success", "pending"],
    ["pending", "success"],
    ["pending", "pending"],
  ].map(([pr, st]) => ({
    event: "pull_request",
    pr: pr as string,
    st: st as string,
    stop: "wait" as const,
  })),
  // pull_request 以外の event は、軽量 2 単位の結果の直積のどれでも止めない
  ...["push", "workflow_dispatch", "schedule"].flatMap((event) =>
    ["success", "failure"].flatMap((pr) =>
      ["success", "failure"].map((st) => ({ event, pr, st, stop: false as const })),
    ),
  ),
];

/**
 * 契約 1〜5 (L6 §10.1) の違反。方式 (needs で待たせる / gate job で cancel) は縛らず、
 * `if` の式を (event, 軽量 2 単位の結果) の場面ごとに評価して、重い単位が起動するか・cancel が走るかで判定する。
 */
export function failFastViolations(parsed: Workflow): string[] {
  const out: string[] = [];
  const jobs = parsed.jobs;
  const win = jobs["harness-check-windows"] as unknown as {
    strategy?: { "fail-fast"?: unknown; matrix?: { shard?: unknown } };
  };
  if (win?.strategy?.["fail-fast"] !== false) out.push("windows_fail_fast_not_false");
  if (JSON.stringify(win?.strategy?.matrix?.shard) !== JSON.stringify(["1/3", "2/3", "3/3"]))
    out.push("windows_matrix_changed");
  const cancelsAnywhere = Object.entries(jobs).some(
    ([id, job]) => !GATE_JOB_IDS.has(id) && CANCEL.test(JSON.stringify(job)),
  );
  const heavyGuarded = HEAVY.some((h) => LIGHT.some((l) => asArray(jobs[h]?.needs).includes(l)));
  if (!cancelsAnywhere && !heavyGuarded) out.push("no_fail_fast_mechanism");
  if (cancelsAnywhere && !canCancel(parsed)) out.push("gate_permission");
  // cancel を行う job が重い単位の完了を待つと、軽量単位の失敗から遅れて止める
  for (const [id, raw] of Object.entries(jobs)) {
    if (GATE_JOB_IDS.has(id) || !CANCEL.test(JSON.stringify(raw))) continue;
    if ([...needsClosure(jobs, id)].some((n) => (HEAVY as readonly string[]).includes(n)))
      out.push(`gate_waits_for_heavy:${id}`);
  }
  for (const sc of SCENARIOS) {
    const results = { [LIGHT[0] as string]: sc.pr, [LIGHT[1] as string]: sc.st } as Record<
      string,
      string
    >;
    const cancel = cancelRuns(parsed, sc.event, results);
    const heavyRuns = HEAVY.map((h) => jobRuns(jobs[h], sc.event, results));
    const label = `${sc.event}:${sc.pr}/${sc.st}`;
    if (sc.stop === false) {
      if (cancel) out.push(`cancels_when_it_must_not:${label}`);
      if (heavyRuns.some((r) => !r)) out.push(`heavy_not_run_when_it_must:${label}`);
    } else if (sc.stop === "wait") {
      if (cancel) out.push(`cancels_before_both_lights_finish:${label}`);
      // 起動できる (needs が完了した) 重い単位を、軽量 2 つがそろう前に条件で飛ばさない
      const skipped = HEAVY.some((h) => {
        const needs = asArray(jobs[h]?.needs);
        const eligible = needs.every((n) => results[n] !== "pending");
        return eligible && !jobRuns(jobs[h], sc.event, results);
      });
      if (skipped) out.push(`heavy_skipped_before_both_lights_finish:${label}`);
    } else if (!cancel && heavyRuns.some((r) => r)) {
      out.push(`heavy_not_stopped:${label}`);
    }
  }
  // 集約の summary は、軽量単位が失敗し重い単位が cancel された run でも出力に到達する
  const aggregate = jobs["harness-check"] as JobLike | undefined;
  const failedRun = Object.fromEntries(
    asArray(aggregate?.needs).map((n) => [
      n,
      (HEAVY as readonly string[]).includes(n) ? "cancelled" : "success",
    ]),
  );
  failedRun[LIGHT[0] as string] = "failure";
  // 軽量単位が failure で重い単位が cancelled の run で、step summary に cancel の理由が実際に書かれる
  const summarised = (aggregate?.steps ?? []).some(
    (st) =>
      stepOutcome(parsed, "harness-check", st, "pull_request", failedRun)?.summary.includes(
        SUMMARY_TEXT,
      ) === true,
  );
  if (!summarised) out.push("summary_missing");
  return out;
}

export function clone(parsed: Workflow): Workflow {
  return JSON.parse(JSON.stringify(parsed)) as Workflow;
}
const NEEDS_IF = ex(
  "!cancelled() && (github.event_name != 'pull_request' || (needs.harness-check-pr-discipline.result == 'success' && needs.harness-check-static.result == 'success'))",
);
export function installNeedsMethod(parsed: Workflow): Workflow {
  const wf = clone(parsed);
  for (const h of HEAVY) {
    const job = wf.jobs[h];
    if (!job) continue;
    job.needs = [...new Set([...asArray(job.needs), ...LIGHT])];
    job.if = NEEDS_IF;
  }
  wf.jobs["harness-check"]?.steps?.push({
    name: "summary",
    if: ex("always()"),
    run: `echo "${SUMMARY_TEXT}" >> "$GITHUB_STEP_SUMMARY"`,
  });
  return wf;
}
export function installGateMethod(parsed: Workflow): Workflow {
  const wf = clone(parsed);
  (wf.jobs as Record<string, unknown>)["lightweight-fail-fast-gate"] = {
    needs: [...LIGHT],
    if: ex("always()"),
    permissions: { actions: "write" },
    "runs-on": "ubuntu-latest",
    steps: [
      {
        name: "cancel the run when a lightweight unit failed",
        if: ex(
          "github.event_name == 'pull_request' && (needs.harness-check-pr-discipline.result == 'failure' || needs.harness-check-static.result == 'failure')",
        ),
        run: `gh run cancel ${ex("github.run_id")}`,
      },
    ],
  };
  wf.jobs["harness-check"]?.steps?.push({
    name: "summary",
    if: ex("always()"),
    run: `echo "${SUMMARY_TEXT}" >> "$GITHUB_STEP_SUMMARY"`,
  });
  return wf;
}
// ---- 022・023: 集約の受け入れ step と shadow の step の構造 ----
const NODE_CALL = /(^|[ ;&|(])node[ ]+[^ ]+/;
const SWALLOW = /[|][|][ ]*(?:\btrue\b|\becho\b|:)|\bset[ ]+[+]e\b|;[ ]*(?:true|exit[ ]+0)[ ]*$/m;
const EXPECT_FROM_WORKFLOW =
  /--expect[a-z-]*[ =][^ \n]*([.]github[/]workflows|harness-check[.]yml)/;
const stripComments = (text: string) => text.replace(/(^|[ ])#.*$/gm, "");
export const SELECTION_REF = /ci-unit-selection/;
type StepLike = {
  name?: string;
  run?: string;
  uses?: string;
  "continue-on-error"?: unknown;
  if?: unknown;
};
const stepText = (s: StepLike) => stripComments(`${s.run ?? ""} ${s.uses ?? ""}`);
function commandProblems(step: StepLike): string[] {
  const out: string[] = [];
  if (!NODE_CALL.test(stripComments(step.run ?? ""))) out.push("not_a_node_command");
  if (step["continue-on-error"] === true || step["continue-on-error"] === "true")
    out.push("continue_on_error");
  if (SWALLOW.test(stripComments(step.run ?? ""))) out.push("failure_swallowed");
  return out;
}
/** 集約 job が、単位の結果の受け入れを呼び、失敗を握り潰さず、期待を分割後の workflow から作らない。 */
export function aggregateAdmissionViolations(parsed: Workflow): string[] {
  const steps = (parsed.jobs["harness-check"]?.steps ?? []) as StepLike[];
  const found = steps.filter((st) => SELECTION_REF.test(stepText(st)));
  if (found.length === 0) return ["no_admission_step"];
  const aggregateNeeds = asArray(parsed.jobs["harness-check"]?.needs);
  const allSuccess = Object.fromEntries(aggregateNeeds.map((n) => [n, "success"]));
  return found.flatMap((st) => [
    ...commandProblems(st),
    // 全単位が success の run で、受け入れの step に到達する (job の条件と先行 step の結果を評価する)
    ...(stepReached(parsed, "harness-check", st, "pull_request", allSuccess)
      ? []
      : ["admission_step_not_run"]),
    // 期待 (--expected*) を分割後の workflow から作らない。rule_digest 用の workflow の参照は許す。
    ...(EXPECT_FROM_WORKFLOW.test(stepText(st)) ? ["expected_from_workflow"] : []),
  ]);
}
export function shadowViolations(parsed: Workflow): string[] {
  const located = Object.entries(parsed.jobs).flatMap(([id, j]) =>
    ((j.steps ?? []) as StepLike[]).map((st) => ({ id, st })),
  );
  const shadow = located.filter(({ st }) => SELECTION_REF.test(stepText(st)));
  if (shadow.length === 0) return ["no_shadow_step"];
  const everyUnit = Object.fromEntries(["classify", ...UNITS].map((u) => [u, "success"]));
  const out = shadow.flatMap(({ st }) => commandProblems(st));
  // run ごとに記録する: 全単位 success の run だけでなく、軽量単位が failure・重い単位が cancelled の run でも到達する
  const failedEvery = Object.fromEntries(
    ["classify", ...UNITS].map((u) => [
      u,
      (HEAVY as readonly string[]).includes(u) ? "cancelled" : "success",
    ]),
  );
  failedEvery[LIGHT[0] as string] = "failure";
  for (const { id, st } of shadow)
    if (
      !stepReached(parsed, id, st, "pull_request", everyUnit) ||
      !stepReached(parsed, id, st, "pull_request", failedEvery)
    )
      out.push("shadow_step_not_run");
  if (
    shadow.some(({ st }) =>
      /enabled *[=: ] *true|--enabled( |$)/i.test(stripComments(st.run ?? "")),
    )
  )
    out.push("enabled_true");
  return out;
}
export function installStep(parsed: Workflow, jobId: string, step: StepLike): Workflow {
  const wf = clone(parsed);
  wf.jobs[jobId]?.steps?.push(step as never);
  return wf;
}
export function installShadowStep(parsed: Workflow, runText: string): Workflow {
  return installStep(parsed, "harness-check", {
    name: "shadow selection record",
    if: ex("always()"),
    run: runText,
  });
}
