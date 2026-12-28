/**
 * 実 CLI の証跡の型と評価 (FR-085 / AC-101 (a))。
 * 契約: dev/docs/design/harness/L6-function-design/human-free-acceptance.md §5、§9 (I5〜I7)
 *
 * 評価は、各 tool use の判定 (tool result) と session ID、切り替えの成立 (active bundle の旧版から
 * 対象版への変化と版上げの exit code)、実行時の settings の同一性、証跡の完全性で決める。
 * model の応答の文は判定に使わない。launcher の SHA-256 は記録するだけで、変化を要求しない
 * (互換更新では launcher を書き換えない、`consumer-runtime-update.md`)。
 * 「process の終了」は確認が無ければ未検証とし、合格の数に入れない (打ち切りそのものは合否に含めない)。
 */

export type Decision = "allow" | "deny";
export type Operation = "edit-clean" | "edit-foreign" | "agent-allowed" | "agent-denied";

/** L6 §5.1: 切り替えの前後で起こす 4 つの操作と、期待する判定。 */
export const EXPECTED_OPERATIONS: ReadonlyArray<readonly [Operation, Decision]> = [
  ["edit-clean", "allow"],
  ["edit-foreign", "deny"],
  ["agent-allowed", "allow"],
  ["agent-denied", "deny"],
];

export interface RuntimeIdentity {
  launcherSha256: string;
  releaseId: string;
  compiledEsmDigest: string;
}

export interface EvidenceDecision {
  phase: "before" | "after";
  operation: Operation;
  decision: Decision;
  hookMessage: string;
}

export interface EvidenceRun {
  phase: "before" | "after";
  exitCode: number | null;
  /** 証跡の取得後に、こちらから打ち切った run。exit code を持たない。 */
  cutOff?: boolean;
  sessionId: string;
  startedAt: string;
  endedAt: string;
}

export interface CliSessionEvidence {
  cliVersion: string;
  command: string[];
  upgrade: {
    exitCode: number;
    before?: RuntimeIdentity;
    after?: RuntimeIdentity;
    targetReleaseId?: string;
    targetCompiledEsmDigest?: string;
  };
  runs: EvidenceRun[];
  decisions: EvidenceDecision[];
  processExit: "confirmed" | "unverified";
  settingsSha256: string;
  registeredSettingsSha256: string;
  /** model の応答の文。判定に使ってはならない。 */
  modelText: string;
}

export interface CliSessionEvaluation {
  ok: boolean;
  failures: string[];
  passed: string[];
  unverified: string[];
}

function identityMissing(identity: RuntimeIdentity | undefined, prefix: string): string[] {
  if (!identity) return [];
  const missing: string[] = [];
  if (!identity.launcherSha256) missing.push(`${prefix}.launcherSha256`);
  if (!identity.releaseId) missing.push(`${prefix}.releaseId`);
  if (!identity.compiledEsmDigest) missing.push(`${prefix}.compiledEsmDigest`);
  return missing;
}

/** 8 組 (phase x operation) がそれぞれ 1 件だけで、未知の操作が無く、拒否は文言を持つこと。 */
function decisionFieldsMissing(evidence: CliSessionEvidence): string[] {
  const missing: string[] = [];
  const counts = new Map<string, number>();
  for (const d of evidence.decisions) {
    const key = `${d.phase}:${d.operation}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (d.decision === "deny" && !d.hookMessage) missing.push("hookMessage");
  }
  const expectedKeys = new Set<string>();
  for (const [operation] of EXPECTED_OPERATIONS) {
    for (const phase of ["before", "after"] as const) expectedKeys.add(`${phase}:${operation}`);
  }
  const exact =
    counts.size === expectedKeys.size && [...expectedKeys].every((key) => counts.get(key) === 1);
  if (!exact) missing.push("decisions");
  return missing;
}

function incompleteFields(evidence: CliSessionEvidence): string[] {
  const missing: string[] = [];
  if (!evidence.cliVersion) missing.push("cliVersion");
  if (evidence.command.length === 0) missing.push("command");
  if (evidence.runs.length === 0) missing.push("runs");
  for (const phase of ["before", "after"] as const) {
    if (!evidence.runs.some((run) => run.phase === phase)) missing.push(`run.${phase}`);
  }
  for (const run of evidence.runs) {
    if (!Number.isInteger(run.exitCode) && !run.cutOff) missing.push("exitCode");
    if (!run.sessionId) missing.push("sessionId");
    if (!run.startedAt) missing.push("startedAt");
    if (!run.endedAt) missing.push("endedAt");
  }
  missing.push(...identityMissing(evidence.upgrade.before, "upgrade.before"));
  missing.push(...identityMissing(evidence.upgrade.after, "upgrade.after"));
  missing.push(...decisionFieldsMissing(evidence));
  return [...new Set(missing)];
}

function decisionMismatches(evidence: CliSessionEvidence): string[] {
  const mismatches: string[] = [];
  for (const [operation, expected] of EXPECTED_OPERATIONS) {
    for (const phase of ["before", "after"] as const) {
      const actual = evidence.decisions.find((d) => d.phase === phase && d.operation === operation);
      if (actual && actual.decision !== expected) mismatches.push(`${phase}:${operation}`);
    }
  }
  return mismatches;
}

function upgradeFailure(upgrade: CliSessionEvidence["upgrade"]): string | undefined {
  if (upgrade.exitCode !== 0) return "upgrade_not_effective:upgrade_exit_code";
  const { before, after } = upgrade;
  if (!before || !after || upgrade.targetReleaseId === undefined) {
    return "upgrade_not_effective:identity_unavailable";
  }
  if (
    after.releaseId === before.releaseId &&
    after.compiledEsmDigest === before.compiledEsmDigest
  ) {
    return "upgrade_not_effective:bundle_unchanged";
  }
  if (
    after.releaseId !== upgrade.targetReleaseId ||
    after.compiledEsmDigest !== upgrade.targetCompiledEsmDigest
  ) {
    return "upgrade_not_effective:bundle_not_target";
  }
  return undefined;
}

export function evaluateCliSessionEvidence(evidence: CliSessionEvidence): CliSessionEvaluation {
  const failures: string[] = [];
  const passed: string[] = [];
  const unverified: string[] = [];

  const missing = incompleteFields(evidence);
  for (const field of missing) failures.push(`evidence_incomplete:${field}`);

  if (new Set(evidence.runs.map((run) => run.sessionId)).size > 1) {
    failures.push("session_id_changed");
  } else if (!missing.includes("sessionId")) {
    passed.push("session_id");
  }

  const mismatches = decisionMismatches(evidence);
  for (const entry of mismatches) failures.push(`decision_mismatch:${entry}`);
  if (mismatches.length === 0 && !missing.includes("decisions")) passed.push("decisions");

  const upgrade = upgradeFailure(evidence.upgrade);
  if (upgrade) failures.push(upgrade);
  else passed.push("upgrade");

  if (evidence.settingsSha256 !== evidence.registeredSettingsSha256) {
    failures.push("settings_diverged");
  } else {
    passed.push("settings");
  }

  const cutOff = evidence.runs.some((run) => run.cutOff);
  if (evidence.processExit === "confirmed" && !cutOff) passed.push("process_exit");
  else unverified.push("process_exit");

  return { ok: failures.length === 0, failures, passed, unverified };
}
