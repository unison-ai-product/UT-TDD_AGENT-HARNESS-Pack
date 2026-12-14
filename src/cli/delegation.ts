import { type SpawnSyncOptions, spawnSync } from "node:child_process";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Command } from "commander";
import { resolveRepositoryRoot } from "../feedback/repository-root.ts";
import {
  canonicalizeReviewRequest,
  issueReviewRequest,
  projectReviewVerdict,
  REVIEW_VERDICT_FILE_ENV,
  type ReviewAttestationRequest,
  resolveReviewAuthorFamily,
} from "../feedback/review-attestation.ts";
import { findSplitReviewRequest } from "../feedback/review-request-split.ts";
import { reviewOutputContract } from "../feedback/review-verdict-contract.ts";
import {
  beginReviewAttempt,
  cleanupReviewAttempt,
  isStrictReviewRequest,
  reviewIdentityDigest,
  reviewVerdictPath,
} from "../feedback/review-verdict-custody.ts";
import { loadUntrackedAddedFiles, loadWorkingTreeStatus } from "../lint/change-impact.ts";
import {
  type AdapterPlan,
  type AdapterProvider,
  buildAdapterPlan,
  buildProviderInvocation,
} from "../runtime/adapter.ts";
import { detectMode } from "../runtime/detect.ts";
import {
  assessReviewSession,
  isReadOnlyDelegationRole,
  reviewGuardMessages,
} from "../runtime/review-guard.ts";
import { dispatch, nodeDeps, type SessionHookInput } from "../runtime/session-log.ts";
import { resolveDelegationRouting } from "../team/delegation-routing.ts";
import {
  reviewAdmissionDenial,
  reviewAuthorFamilyDenial,
  reviewIdentityDeclared,
  reviewIdentityDenial,
} from "./review-admission.ts";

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
}

export interface AdapterExecutionInput {
  sessionPrefix: string;
  toolName: string;
  jsonOut?: boolean;
  reviewRole?: string;
  review?: {
    request: ReviewAttestationRequest;
    verdictFile: string;
    attempt: number;
    startedAt: string;
  };
}

export interface AdapterExecutionResult {
  executed: true;
  exit_code: number | null;
  signal: string | null;
  review?: ReturnType<typeof projectReviewVerdict>;
}

export interface DelegationCommandDeps extends AdapterExecutionDeps {
  resolveTaskText: (opts: { task?: string; taskFile?: string }) => string | null;
  taskFileOptionDescription: string;
}

export function adapterExecutionEnv(
  provider: AdapterProvider,
  extraEnv: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const legacyPrefix = ["HE", "LIX"].join("");
  for (const key of [
    [legacyPrefix, "ALLOW", "RAW", "CLAUDE"].join("_"),
    [legacyPrefix, "RAW", "CLAUDE", "REASON"].join("_"),
    [legacyPrefix, "ALLOW", "RAW", "CODEX"].join("_"),
    [legacyPrefix, "RAW", "CODEX", "REASON"].join("_"),
    [legacyPrefix, "CLAUDE", "BIN"].join("_"),
    [legacyPrefix, "CODEX", "BIN"].join("_"),
  ]) {
    delete env[key];
  }
  if (provider !== "claude" && provider !== "codex") return env;
  return {
    ...env,
    ...extraEnv,
    // `claude --print` is a finite delegated process, not the live VS Code
    // session that owns asyncRewake delivery.  A long-lived Stop hook keeps
    // the delegated provider's stdio/process tree open on Windows.
    ...(provider === "claude" ? { UT_TDD_DISABLE_CLAUDE_MEMORY_WAKE: "1" } : {}),
  };
}

/** review-guard の before/after。untracked-added と同じ `-z` 生 path 表現で取る (issue #721 Sol r2)。 */
function safeLoadChangedFiles(repoRoot: string): string[] {
  try {
    return loadWorkingTreeStatus(repoRoot).changed;
  } catch {
    return [];
  }
}

/** untracked-added exemption 用 (issue #721)。取得失敗時は exemption なし (fail-close 側)。 */
export function safeLoadUntrackedAddedFiles(repoRoot: string): string[] {
  try {
    return loadUntrackedAddedFiles(repoRoot);
  } catch {
    return [];
  }
}

function nowIso(): string {
  return new Date(performance.timeOrigin + performance.now()).toISOString();
}

/**
 * `candidate` が repo の外にあるか。
 *
 * reviewer は read-only 契約 (`isReadOnlyDelegationRole` / `assessReviewSession`) の下で動くため、
 * verdict file を repo 内に置くと reviewer の書き込みがツリー改変として誤検知される。
 * 純関数なので合成 path で直接検証できる (U-RVATT-017)。
 */
export function isOutsideRepo(repoRoot: string, candidate: string): boolean {
  const rel = relative(resolve(repoRoot), resolve(candidate));
  return rel !== "" && rel !== "." && rel.startsWith("..");
}

/**
 * Claude の delegated review にだけ渡す、verdict file 一本の編集許可。
 *
 * `acceptEdits` は repository 全体の編集を許して read-only reviewer 境界を壊すため使わない。
 * custody が consumer-derived path を確定した後、その repo-relative exact path だけを
 * Claude Code の `Edit(...)` permission rule として渡す。Edit rule は Write/Edit 系の
 * built-in editing toolsへ共通適用される。
 */
export function claudeReviewVerdictEditRule(
  repoRoot: string,
  verdictFile: string,
): string | undefined {
  const rel = relative(resolve(repoRoot), resolve(verdictFile));
  if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return undefined;
  const normalized = rel.replaceAll("\\", "/");
  // Permission rule grammarを広げない。正規custody pathの構成文字だけを受理する。
  if (
    !/^\.ut-tdd\/review\/verdicts\/[a-f0-9]{64}\/attempts\/attempt-[1-9][0-9]*\/verdict\.txt$/.test(
      normalized,
    )
  ) {
    return undefined;
  }
  return `Edit(${normalized})`;
}

export function executeAdapterPlanForCli(
  plan: AdapterPlan,
  input: AdapterExecutionInput,
  depsInput: AdapterExecutionDeps,
): AdapterExecutionResult {
  const sessionId = `${input.sessionPrefix}-${Date.now()}`;
  const repoRoot = resolveRepositoryRoot(process.cwd());
  const now = depsInput.now ?? nowIso;
  const deps = nodeDeps(repoRoot, depsInput.gitHead);
  if (input.jsonOut) {
    deps.warn = (message) => process.stderr.write(`${message}\n`);
  }
  const startInput: SessionHookInput = {
    hook_event_name: "SessionStart",
    session_id: sessionId,
  };
  depsInput.runSessionStartSideEffects({
    repoRoot,
    input: startInput,
    deps,
    json: Boolean(input.jsonOut),
  });
  dispatch(startInput, deps, "SessionStart");

  const guardActive = input.reviewRole !== undefined && isReadOnlyDelegationRole(input.reviewRole);
  const treeBefore = guardActive ? safeLoadChangedFiles(repoRoot) : [];
  const invocation = buildProviderInvocation({
    provider: plan.provider,
    command: plan.command,
    args: plan.args,
  });
  const runSpawnSync: AdapterSpawnSync =
    depsInput.spawnSync ?? ((command, args, options) => spawnSync(command, args, options));
  const child = runSpawnSync(invocation.command, invocation.args, {
    input: plan.stdin,
    stdio:
      plan.stdin === undefined
        ? ["inherit", input.jsonOut ? 2 : "inherit", "inherit"]
        : ["pipe", input.jsonOut ? 2 : "inherit", "inherit"],
    env: adapterExecutionEnv(plan.provider, plan.env),
    shell: invocation.shell ?? false,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments ?? false,
    windowsHide: true,
  });
  let reviewResult: ReturnType<typeof projectReviewVerdict> | undefined;
  if (input.review) {
    try {
      reviewResult = projectReviewVerdict({
        repoRoot,
        request: input.review.request,
        attestation: {
          provider: plan.provider,
          role: input.reviewRole ?? "reviewer",
          model: plan.model ?? "unknown",
          pr: input.review.request.pr,
          head: input.review.request.exactHead,
          reviewRevision: input.review.request.reviewRevision,
          startedAt: input.review.startedAt,
          completedAt: now(),
          exitCode: child.status ?? 1,
          attempt: input.review.attempt,
          invocationNonce: input.review.request.invocationNonce,
        },
        verdictFile: input.review.verdictFile,
      });
      if (reviewResult.ok && isStrictReviewRequest(input.review.request)) {
        cleanupReviewAttempt({
          repoRoot,
          requestDigest: reviewIdentityDigest(input.review.request),
          attempt: input.review.attempt,
          verdictPath: input.review.verdictFile,
          receiptDigest: reviewResult.digest,
          exactHead: input.review.request.exactHead,
          now: now(),
        });
      }
    } catch {
      reviewResult = { ok: false, reason: "review_custody_cleanup_failed" };
    }
  }
  if (child.error) {
    process.stderr.write(`${plan.provider}: failed to launch (${String(child.error)})\n`);
  }
  if (guardActive && input.reviewRole) {
    const assessment = assessReviewSession({
      role: input.reviewRole,
      before: treeBefore,
      after: safeLoadChangedFiles(repoRoot),
      untrackedAdded: safeLoadUntrackedAddedFiles(repoRoot),
    });
    for (const message of reviewGuardMessages(assessment)) process.stderr.write(`${message}\n`);
  }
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
  const exitCode = child.status === 0 && reviewResult?.ok === false ? 1 : child.status;
  return {
    executed: true,
    exit_code: exitCode ?? null,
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
    .option("--review-author-family <family>", "author family under review (codex|claude)")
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
        // role 検証 + role/intent ベースの model/effort routing (PLAN-L7-255)。
        // 明示 --model/--effort は routing より常に優先される。
        const routing = resolveDelegationRouting({
          provider,
          role: opts.role,
          task,
          model: opts.model,
          effort: opts.effort,
        });
        if (!routing.ok) {
          process.stderr.write(`${routing.message}\n`);
          process.exitCode = 1;
          return;
        }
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
        const routingAudit =
          `delegation-routing: model=${routing.model} (${routing.model_source}) ` +
          `effort=${routing.effort} (${routing.effort_source})` +
          (routing.review_lane ? ` lane=${routing.review_lane}` : "") +
          (routing.task_intent ? ` intent=${routing.task_intent}` : "");
        // 著者族は provider から独立した事実 (委譲を実行している runtime) から取る。判別できなければ落とす。
        const authorFamily = reviewIdentityRequested
          ? resolveReviewAuthorFamily({
              explicit: opts.reviewAuthorFamily,
              currentRuntime: detection.currentRuntime,
            })
          : null;
        const familyDenial = reviewAuthorFamilyDenial(reviewIdentityRequested, authorFamily);
        if (familyDenial) {
          process.stderr.write(familyDenial);
          process.exitCode = 1;
          return;
        }
        let reviewRequest: ReviewAttestationRequest | undefined =
          reviewIdentityRequested && authorFamily && reviewPr && reviewHead && reviewRevision
            ? canonicalizeReviewRequest({
                memoryId:
                  opts.reviewMemoryId?.trim() ||
                  `review:${reviewPr}:${reviewHead}:${reviewRevision}`,
                pr: Number(reviewPr),
                exactHead: reviewHead,
                reviewRevision,
                authorFamily,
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
                authorFamily: reviewRequest.authorFamily,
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
            ? `${task}\n\n${reviewOutputContract(verdictFile, metadata)}`
            : task;
          const nextPlan = buildAdapterPlan(
            {
              provider,
              role: opts.role,
              task: taskForAdapter,
              model: routing.model,
              effort: routing.effort,
              execute: Boolean(opts.execute),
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
          nextPlan.messages.push(routingAudit);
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
            reviewRole: opts.role,
            ...(reviewRequest && reviewVerdictFile
              ? {
                  review: {
                    request: reviewRequest,
                    verdictFile: reviewVerdictFile,
                    attempt: reviewAttempt,
                    startedAt,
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
