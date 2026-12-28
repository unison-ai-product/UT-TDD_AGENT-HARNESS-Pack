import { isAbsolute, relative, resolve, sep } from "node:path";
import { resolveRepositoryRoot } from "../feedback/repository-root.ts";
import { loadUntrackedAddedFiles, loadWorkingTreeStatus } from "../lint/change-impact.ts";
import type { AdapterProvider } from "../runtime/adapter.ts";
import { dispatch, nodeDeps, type SessionHookInput } from "../runtime/session-log.ts";
import { reapDelegationRecords } from "../team/delegation-reap.ts";
import {
  abandonDelegationRecord,
  commitDelegationRecord,
  DELEGATION_CHILD_TIMEOUT_MS,
  DELEGATION_RECORD_REASONS,
  type DelegationRecordStep,
  reserveDelegationRecord,
} from "../team/delegation-record.ts";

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
export function safeLoadChangedFiles(repoRoot: string): string[] {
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

/**
 * runtime 委譲の audit record (#2522)。`reservation` は起動前の確保の結果で、失敗したら起動しない。
 * `finish` は終了時の確定。role は review guard の判定にも使う。
 */
/** 子プロセスの結果のうち record に要る部分。`error` かつ `pid` 無しは起動に至らなかった場合。 */
export interface DelegationChildResult {
  readonly status: number | null;
  readonly error?: Error;
  readonly pid?: number;
}

export interface RuntimeRecord {
  readonly role: string;
  readonly reservation: DelegationRecordStep;
  readonly finish: (child: DelegationChildResult) => DelegationRecordStep;
}

export interface BeginRuntimeRecordInput {
  readonly provider: AdapterProvider;
  readonly role: string;
  readonly routing: { readonly model?: string; readonly review_lane?: unknown };
  readonly deps: { readonly gitHead: () => string | null };
}

/**
 * runtime 委譲 (`ut-tdd claude|codex`) の開始時点 (HEAD と時刻) を取り、起動前に record を確保する。
 * 確保の前に期限切れで owner の無い予約を回収する (§3.2.1)。HEAD を読めなければ head は null で残る。
 */
export function beginRuntimeRecord(input: BeginRuntimeRecordInput): RuntimeRecord {
  const { provider, role, routing, deps } = input;
  const gitHead = deps.gitHead;
  const headAtStart = gitHead();
  const startedAt = new Date().toISOString();
  const repoRoot = resolveRepositoryRoot(process.cwd());
  reapDelegationRecords({ repoRoot, headNow: headAtStart, now: new Date() });
  const reviewLane = Boolean(routing.review_lane);
  const model = routing.model ?? null;
  const reserved = reserveDelegationRecord({
    repoRoot,
    provider,
    reviewLane,
    model,
    headAtStart,
    startedAt,
  });
  return {
    role,
    reservation: reserved.ok ? { ok: true } : { ok: false, reason: reserved.reason },
    finish: (child) => {
      if (!reserved.ok) return { ok: false, reason: reserved.reason };
      if (child.error !== undefined && !child.pid) {
        // 起動に至らなかった予約は解決して残す。解決できなければ予約は未解決のまま。
        const abandoned = abandonDelegationRecord(reserved.reservation);
        return abandoned.ok
          ? { ok: false, reason: DELEGATION_RECORD_REASONS.notStarted }
          : abandoned;
      }
      return commitDelegationRecord(reserved.reservation, {
        provider,
        role,
        model,
        reviewLane,
        headAtStart,
        headAtEnd: gitHead(),
        startedAt,
        completedAt: new Date().toISOString(),
        exitCode: child.status,
      });
    },
  };
}

/** 起動前の確保が失敗していれば、その reason。起動してはならない。 */
export function reservationRefusal(runtime: RuntimeRecord | undefined): string | undefined {
  return runtime && !runtime.reservation.ok ? runtime.reservation.reason : undefined;
}

/** 起動前の確保が失敗していれば reason を stderr へ出し、起動しない結果を返す。 */
export function launchRefusal(
  runtime: RuntimeRecord | undefined,
): { executed: false; exit_code: 1; signal: null } | undefined {
  const refusal = reservationRefusal(runtime);
  if (refusal === undefined) return undefined;
  process.stderr.write(`${refusal}\n`);
  return { executed: false, exit_code: 1, signal: null };
}

/** 子プロセスの exit code。確定に失敗したら 1 (reason を stderr へ)。review 不合格なら 1。 */
export function delegationExitCode(
  status: number | null,
  reviewOk: boolean | undefined,
  commit: DelegationRecordStep | undefined,
): number | null {
  if (commit && !commit.ok) {
    process.stderr.write(`${commit.reason}\n`);
    return 1;
  }
  return status === 0 && reviewOk === false ? 1 : (status ?? null);
}

export interface DelegationSessionStart {
  readonly sessionId: string;
  readonly repoRoot: string;
  readonly jsonOut: boolean;
  readonly gitHead: () => string | null;
  readonly runSideEffects: (input: {
    repoRoot: string;
    input: SessionHookInput;
    deps: ReturnType<typeof nodeDeps>;
    json?: boolean;
  }) => void;
}

/** 委譲 session の SessionStart を送り、以降の hook 送出に使う deps を返す。 */
export function startDelegationSession(args: DelegationSessionStart): ReturnType<typeof nodeDeps> {
  const deps = nodeDeps(args.repoRoot, args.gitHead);
  if (args.jsonOut) deps.warn = (message) => process.stderr.write(`${message}\n`);
  const startInput: SessionHookInput = {
    hook_event_name: "SessionStart",
    session_id: args.sessionId,
  };
  args.runSideEffects({
    repoRoot: args.repoRoot,
    input: startInput,
    deps,
    json: args.jsonOut,
  });
  dispatch(startInput, deps, "SessionStart");
  return deps;
}

/**
 * 子の起動 options のうち、実行時間の上限に関わる部分。record を持つ委譲は予約の deadlineAt と同じ窓
 * (`DELEGATION_CHILD_TIMEOUT_MS`) で必ず kill する (L6 §3.1)。record を持たない委譲は従来どおり無期限。
 */
export function childSpawnBound(runtime: RuntimeRecord | undefined): {
  windowsHide: true;
  timeout?: number;
  killSignal?: "SIGKILL";
} {
  return runtime
    ? { windowsHide: true, timeout: DELEGATION_CHILD_TIMEOUT_MS, killSignal: "SIGKILL" }
    : { windowsHide: true };
}
