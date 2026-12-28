import { type SpawnSyncOptions, spawnSync } from "node:child_process";
import type { Command } from "commander";
import { resolveRepositoryRoot } from "../feedback/repository-root.ts";
import {
  canonicalizeReviewRequest,
  issueReviewRequest,
  type projectReviewVerdict,
  REVIEW_VERDICT_FILE_ENV,
  type ReviewAttestationRequest,
} from "../feedback/review-attestation.ts";
import { findSplitReviewRequest } from "../feedback/review-request-split.ts";
import { reviewOutputContract } from "../feedback/review-verdict-contract.ts";
import {
  beginReviewAttempt,
  reviewIdentityDigest,
  reviewVerdictPath,
} from "../feedback/review-verdict-custody.ts";
import {
  type AdapterPlan,
  type AdapterProvider,
  buildAdapterPlan,
  buildProviderInvocation,
} from "../runtime/adapter.ts";
import type { CodexModelPorts } from "../runtime/codex-model/resolution.ts";
import { detectMode } from "../runtime/detect.ts";
import {
  assessReviewSession,
  isReadOnlyDelegationRole,
  reviewGuardMessages,
} from "../runtime/review-guard.ts";
import { dispatch, type nodeDeps, type SessionHookInput } from "../runtime/session-log.ts";
import { resolveReviewAuthorship } from "../shared/review-family.ts";
import { routeDelegation } from "./codex-launch.ts";
import {
  adapterExecutionEnv,
  beginRuntimeRecord,
  childSpawnBound,
  claudeReviewVerdictEditRule,
  delegationExitCode,
  isOutsideRepo,
  launchRefusal,
  type RuntimeRecord,
  safeLoadChangedFiles,
  safeLoadUntrackedAddedFiles,
  startDelegationSession,
} from "./delegation-support.ts";
import {
  reviewAdmissionDenial,
  reviewAuthorFamilyDenial,
  reviewIdentityDeclared,
  reviewIdentityDenial,
} from "./review-admission.ts";
import { namespaceRefusal, projectDelegatedReview } from "./review-delegation-projection.ts";
import {
  createGhReviewPolicyPorts,
  finalizeReviewPolicy,
  type ReviewPolicyContext,
  type ReviewPolicyPorts,
  reviewPolicyForCli,
} from "./review-policy.ts";

export {
  adapterExecutionEnv,
  claudeReviewVerdictEditRule,
  isOutsideRepo,
  safeLoadUntrackedAddedFiles,
};

export interface AdapterExecutionDeps {
  gitHead: () => string | null;
  runSessionStartSideEffects: (input: {
    repoRoot: string;
    input: SessionHookInput;
    deps: ReturnType<typeof nodeDeps>;
    json?: boolean;
  }) => void;
  writeHandoverWarnings: () => void;
  now?: () => string;
  spawnSync?: AdapterSpawnSync;
  /** Harness Policy Guard 段 B の status 投稿と close (既定は gh)。 */
  policyPorts?: ReviewPolicyPorts;
}

export type AdapterSpawnSync = (
  command: string,
  args: readonly string[],
  options: SpawnSyncOptions,
) => AdapterSpawnResult;

export interface AdapterSpawnResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
  pid?: number;
}

export interface AdapterExecutionInput {
  sessionPrefix: string;
  toolName: string;
  jsonOut?: boolean;
  reviewRole?: string;
  /** runtime 委譲だけが持つ。開始時の HEAD を持ち、終了時に audit record を書く (#2522)。 */
  runtime?: RuntimeRecord;
  review?: {
    request: ReviewAttestationRequest;
    verdictFile: string;
    attempt: number;
    startedAt: string;
    /** 対象の PR だけ。verdict 記録後に `harness-policy` status を投稿する (L6 §6)。 */
    policy?: ReviewPolicyContext;
  };
}

export interface AdapterExecutionResult {
  executed: boolean;
  exit_code: number | null;
  signal: string | null;
  review?: ReturnType<typeof projectReviewVerdict>;
}

export interface DelegationCommandDeps extends AdapterExecutionDeps {
  /** test 用。省略時は実 CLI の一覧と git common dir の記録を使う (#2939)。 */
  codexModelPorts?: CodexModelPorts;
  resolveTaskText: (opts: { task?: string; taskFile?: string }) => string | null;
  taskFileOptionDescription: string;
}

function nowIso(): string {
  return new Date(performance.timeOrigin + performance.now()).toISOString();
}

export function executeAdapterPlanForCli(
  plan: AdapterPlan,
  input: AdapterExecutionInput,
  depsInput: AdapterExecutionDeps,
): AdapterExecutionResult {
  return (
    launchRefusal(input.runtime) ??
    namespaceRefusal(plan, input) ??
    runAdapterPlan(plan, input, depsInput)
  );
}

function runAdapterPlan(
  plan: AdapterPlan,
  input: AdapterExecutionInput,
  depsInput: AdapterExecutionDeps,
): AdapterExecutionResult {
  const sessionId = `${input.sessionPrefix}-${Date.now()}`;
  const repoRoot = resolveRepositoryRoot(process.cwd());
  const now = depsInput.now ?? nowIso;
  const deps = startDelegationSession({
    sessionId,
    repoRoot,
    jsonOut: Boolean(input.jsonOut),
    gitHead: depsInput.gitHead,
    runSideEffects: depsInput.runSessionStartSideEffects,
  });

  const reviewRole = input.reviewRole ?? input.runtime?.role;
  const guardActive = reviewRole !== undefined && isReadOnlyDelegationRole(reviewRole);
  const treeBefore = guardActive ? safeLoadChangedFiles(repoRoot) : [];
  const invocation = buildProviderInvocation({
    provider: plan.provider,
    command: plan.command,
    args: plan.args,
  });
  const runSpawnSync: AdapterSpawnSync =
    depsInput.spawnSync ?? ((command, args, options) => spawnSync(command, args, options));
  const childEnv = adapterExecutionEnv(plan.provider, plan.env);
  const child = runSpawnSync(invocation.command, invocation.args, {
    input: plan.stdin,
    stdio:
      plan.stdin === undefined
        ? ["inherit", input.jsonOut ? 2 : "inherit", "inherit"]
        : ["pipe", input.jsonOut ? 2 : "inherit", "inherit"],
    env: childEnv,
    shell: invocation.shell ?? false,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments ?? false,
    ...childSpawnBound(input.runtime),
  });
  const reviewResult = input.review
    ? projectDelegatedReview({
        plan,
        review: input.review,
        reviewRole: reviewRole ?? "reviewer",
        repoRoot,
        childEnv,
        childStatus: child.status ?? 1,
        now,
      })
    : undefined;
  if (reviewResult?.ok && input.review?.policy) {
    // verdict を記録した後に限る。記録の無い review は status を投稿しない (pending のまま review をやり直す)。
    finalizeReviewPolicy({
      context: input.review.policy,
      verdictFile: input.review.verdictFile,
      ports: depsInput.policyPorts ?? createGhReviewPolicyPorts(),
    });
  }
  if (child.error) {
    process.stderr.write(`${plan.provider}: failed to launch (${String(child.error)})\n`);
  }
  if (guardActive && reviewRole) {
    const assessment = assessReviewSession({
      role: reviewRole,
      before: treeBefore,
      after: safeLoadChangedFiles(repoRoot),
      untrackedAdded: safeLoadUntrackedAddedFiles(repoRoot),
    });
    for (const message of reviewGuardMessages(assessment)) process.stderr.write(`${message}\n`);
  }
  const commit = input.runtime?.finish(child);
  dispatch(
    {
      hook_event_name: "PostToolUse",
      session_id: sessionId,
      tool_name: input.toolName,
      tool_input: { command: `${plan.command} ${plan.args.join(" ")}` },
      tool_response: { outcome: child.status === 0 ? "ok" : "error" },
    },
    deps,
    "PostToolUse",
  );
  dispatch(
    {
      hook_event_name: "Stop",
      session_id: sessionId,
    },
    deps,
    "Stop",
  );
  depsInput.writeHandoverWarnings();
  return {
    executed: true,
    exit_code: delegationExitCode(child.status, reviewResult?.ok, commit),
    signal: child.signal ?? null,
    ...(reviewResult ? { review: reviewResult } : {}),
  };
}

function runtimeCommand(
  program: Command,
  provider: AdapterProvider,
  deps: DelegationCommandDeps,
): Command {
  return program
    .command(provider)
    .description(`${provider} runtime adapter command`)
    .requiredOption("--role <role>", "delegation role")
    .option("--task <text>", "task text")
    .option("--task-file <path>", deps.taskFileOptionDescription)
    .option("--model <model>", "provider model override for this call")
    .option("--effort <level>", "provider reasoning effort override for this call")
    .option("--review-pr <number>", "reviewed pull request number")
    .option("--review-head <sha>", "exact reviewed HEAD SHA")
    .option("--review-revision <id>", "review revision identity")
    .option("--review-author-family <family>", "author families (codex|claude|gemini, a,b)")
    .option("--review-author-model <model>", "author model under review (blind-review requires it)")
    .option("--review-memory-id <id>", "canonical review request memory identity")
    .option("--execute", "execute provider CLI instead of dry-run")
    .option("--json", "JSON output")
    .action(
      (
        opts: {
          role: string;
          task?: string;
          taskFile?: string;
          model?: string;
          effort?: string;
          reviewPr?: string;
          reviewHead?: string;
          reviewRevision?: string;
          reviewAuthorFamily?: string;
          reviewMemoryId?: string;
          reviewAuthorModel?: string;
          execute?: boolean;
          json?: boolean;
        },
        command: Command,
      ) => {
        const task = deps.resolveTaskText(opts);
        if (!task) {
          process.stderr.write("adapter requires exactly one of --task or --task-file\n");
          process.exitCode = 1;
          return;
        }
        const detection = detectMode();
        // role 検証 + model/effort routing (PLAN-L7-255)。codex の実起動は 1 回だけ解決する (#2939)。
        const request = { provider, role: opts.role, task, model: opts.model, effort: opts.effort };
        const execute = Boolean(opts.execute);
        const launch = routeDelegation({
          ...request,
          execute,
          codexModelPorts: deps.codexModelPorts,
        });
        if (!launch) return;
        const { routing, resolvedModel } = launch;
        // レビュー識別子は opt-in。識別子を 1 つでも渡した時点で「verdict を出す宣言」とみなし、
        // 部分指定は fail-close する (どの成果物への verdict か不明な receipt を作らせない)。
        // 未宣言レビューは breach 判定の対象にならず、merge_ready に届かないだけである (D2 の責務)。
        // --review-author-family も宣言入力に含める (単独指定の silent discard を防ぐ、PR #214)。
        const reviewIdentityRequested = reviewIdentityDeclared(opts);
        const identityDenial = reviewIdentityDenial(opts, routing.review_lane);
        if (identityDenial) {
          process.stderr.write(`${identityDenial}\n`);
          process.exitCode = 1;
          return;
        }
        const { reviewPr, reviewHead, reviewRevision } = opts;
        const startedAt = deps.now?.() ?? nowIso();
        const repoRoot = resolveRepositoryRoot(process.cwd());
        const jsonOut = Boolean(opts.json);
        // 著者族は provider から独立した事実 (委譲を実行している runtime) から取る。判別できなければ落とす。
        const authorship = reviewIdentityRequested
          ? resolveReviewAuthorship({
              explicit: opts.reviewAuthorFamily,
              currentRuntime: detection.currentRuntime,
            })
          : null;
        const familyDenial = reviewAuthorFamilyDenial(reviewIdentityRequested, authorship);
        if (familyDenial) {
          process.stderr.write(familyDenial);
          process.exitCode = 1;
          return;
        }
        let reviewRequest: ReviewAttestationRequest | undefined =
          reviewIdentityRequested && authorship && reviewPr && reviewHead && reviewRevision
            ? canonicalizeReviewRequest({
                memoryId:
                  opts.reviewMemoryId?.trim() ||
                  `review:${reviewPr}:${reviewHead}:${reviewRevision}`,
                pr: Number(reviewPr),
                exactHead: reviewHead,
                reviewRevision,
                ...authorship,
                authorModel: opts.reviewAuthorModel,
                requestedAt: startedAt,
              })
            : undefined;
        if (reviewRequest && !Number.isInteger(reviewRequest.pr)) {
          process.stderr.write("review_pr_required: --review-pr must be an integer\n");
          process.exitCode = 1;
          return;
        }
        const admissionDenial =
          reviewRequest && routing.review_lane
            ? reviewAdmissionDenial({
                revision: reviewRevision,
                extraArgs: command.args,
                ...reviewRequest,
                provider,
                model: routing.model,
                authorModel: opts.reviewAuthorModel,
                lane: routing.review_lane,
              })
            : undefined;
        if (admissionDenial) {
          process.stderr.write(`${admissionDenial}\n`);
          process.exitCode = 1;
          return;
        }
        const reviewPolicy = reviewPolicyForCli(repoRoot, reviewRequest, routing.review_lane);
        let reviewAttempt = 1;
        let reviewVerdictFile =
          reviewRequest && routing.review_lane
            ? reviewVerdictPath(repoRoot, reviewIdentityDigest(reviewRequest), reviewAttempt)
            : undefined;
        const buildPlan = (verdictFile: string | undefined) => {
          const metadata =
            reviewRequest && verdictFile
              ? {
                  schemaVersion: "ut-tdd.review-verdict/v1",
                  requestDigest: reviewIdentityDigest(reviewRequest),
                  attempt: reviewAttempt,
                  pr: reviewRequest.pr,
                  exactHead: reviewRequest.exactHead,
                  reviewRevision: reviewRequest.reviewRevision,
                  reviewerProvider: provider,
                  reviewerModel: routing.model,
                  invocationNonce: reviewRequest.invocationNonce ?? "",
                }
              : undefined;
          const taskForAdapter = routing.review_lane
            ? `${task}${reviewPolicy ? `\n\n${reviewPolicy.section}` : ""}\n\n${reviewOutputContract(verdictFile, metadata, opts.role)}`
            : task;
          const nextPlan = buildAdapterPlan(
            {
              provider,
              role: opts.role,
              task: taskForAdapter,
              model: routing.model,
              effort: routing.effort,
              execute: Boolean(opts.execute),
              resolvedModel,
            },
            detection.mode,
          );
          if (provider === "claude" && verdictFile) {
            const editRule = claudeReviewVerdictEditRule(repoRoot, verdictFile);
            if (!editRule) {
              return {
                ...nextPlan,
                available: false,
                messages: [...nextPlan.messages, "review_verdict_permission_path_invalid"],
              };
            }
            nextPlan.args.push("--allowedTools", editRule);
          }
          nextPlan.messages.push(...launch.auditLines);
          if (verdictFile) {
            nextPlan.env = { ...(nextPlan.env ?? {}), [REVIEW_VERDICT_FILE_ENV]: verdictFile };
          }
          return nextPlan;
        };
        let plan = buildPlan(reviewVerdictFile);
        if (!plan.available) {
          process.stderr.write(`${plan.messages.join("\n")}\n`);
          process.exitCode = 1;
          return;
        }
        if (!opts.execute) {
          process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
          return;
        }
        if (reviewRequest) {
          // UTV4-AC-010 (#421): 非終端の別 memoryId の request があれば mint / provider 起動の前に拒否する。
          const split = findSplitReviewRequest({ repoRoot, request: reviewRequest });
          const issued = split.ok
            ? issueReviewRequest({ repoRoot, request: reviewRequest, strict: true })
            : split;
          if (!issued.ok) {
            process.stderr.write(`${issued.reason}\n`);
            process.exitCode = 1;
            return;
          }
          reviewRequest = issued.request;
          const attempt = beginReviewAttempt({
            repoRoot,
            request: reviewRequest,
            provider,
            model: routing.model,
            authorModel: opts.reviewAuthorModel,
            now: startedAt,
          });
          if (!attempt.ok) {
            process.stderr.write(`${attempt.reason}\n`);
            process.exitCode = 1;
            return;
          }
          reviewAttempt = attempt.attempt;
          reviewVerdictFile = attempt.path;
          plan = buildPlan(reviewVerdictFile);
          if (!plan.available) {
            process.stderr.write(`${plan.messages.join("\n")}\n`);
            process.exitCode = 1;
            return;
          }
        }
        const execution = executeAdapterPlanForCli(
          plan,
          {
            sessionPrefix: provider,
            toolName: provider,
            jsonOut,
            runtime: beginRuntimeRecord({ provider, role: opts.role, routing, deps }),
            ...(reviewRequest && reviewVerdictFile
              ? {
                  review: {
                    request: reviewRequest,
                    verdictFile: reviewVerdictFile,
                    attempt: reviewAttempt,
                    startedAt,
                    ...(reviewPolicy ? { policy: reviewPolicy } : {}),
                  },
                }
              : {}),
          },
          deps,
        );
        if (jsonOut) {
          process.stdout.write(`${JSON.stringify({ ...plan, ...execution }, null, 2)}\n`);
        }
        process.exitCode = execution.exit_code ?? 1;
      },
    );
}

export function registerDelegationCommands(program: Command, deps: DelegationCommandDeps): void {
  runtimeCommand(program, "codex", deps);
  runtimeCommand(program, "claude", deps);
}
