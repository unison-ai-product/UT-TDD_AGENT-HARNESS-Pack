import type { LintResult } from "../lint/lint-result.ts";

export interface DoctorTiming {
  id: string;
  duration_ms: number;
  ok: boolean;
  message_count: number;
  substeps?: { id: string; duration_ms: number }[];
}

export interface DoctorResult extends LintResult {
  timings?: DoctorTiming[];
}

export interface DoctorCheckResult {
  ok: boolean;
  messages: string[];
}

export interface DoctorResultInput {
  leadingMessages: string[];
  checks: DoctorCheckResult[];
  timings?: DoctorTiming[];
}

// 自分で `doctor: ` を付けた check (claude-version-floor) の行に二重に付けない。
const DOCTOR_PREFIX = "doctor: ";

/**
 * timings は check の実行順で届くので、行と同じ出力順に並べ、行がどの check のものかを対応させる。
 * 実行されなかった check にも 1 件を置く (無いと、後ろの行の対応がずれる)。
 */
export function timingsInOutputOrder(
  checkIds: readonly string[],
  checks: readonly DoctorCheckResult[],
  timings: readonly DoctorTiming[],
): DoctorTiming[] {
  const byId = new Map(timings.map((timing) => [timing.id, timing] as const));
  return checkIds.map(
    (id, index) =>
      byId.get(id) ?? {
        id,
        duration_ms: 0,
        ok: checks[index].ok,
        message_count: checks[index].messages.length,
      },
  );
}

export function buildDoctorResult(input: DoctorResultInput): DoctorResult {
  const result: DoctorResult = {
    ok: input.checks.every((check) => check.ok),
    messages: [
      ...input.leadingMessages,
      ...input.checks.flatMap((check) =>
        check.messages.map((message) =>
          message.startsWith(DOCTOR_PREFIX) ? message : `${DOCTOR_PREFIX}${message}`,
        ),
      ),
    ],
  };
  if (input.timings) result.timings = input.timings;
  return result;
}
