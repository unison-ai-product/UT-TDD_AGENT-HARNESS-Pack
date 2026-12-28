// レッドチームの gate を実際の PR の経路 (`ut-tdd github guard`) へ接続する (UTV4-AC-092 / 094、Issue #2482)。
// repo の実体の読み取りは RepoGatePort に閉じ込め、判定は contract.ts / release-gate.ts の純粋関数で行う。
// 失敗はすべて finding にする (fail-close。例外を投げない)。

import { posix } from "node:path";
import { placedAuthoringSourcePath } from "../shared/design-root.ts";
import {
  type AttackRecord,
  type Finding,
  type FindingsResult,
  lintAttackRecord,
  lintThreatScenarioMap,
  type TrustedBaseline,
} from "./contract.ts";
import { evaluateRedTeamReleaseGate, prRerunDenial, type Resolution } from "./release-gate.ts";
import { SCENARIOS, SURFACE_PATHS, THREATS } from "./threat-scenario-registry.ts";

export const BASELINE_PATH = "dev/docs/governance/redteam-baseline.json";
export const REGISTRY_PATH = "src/redteam/threat-scenario-registry.ts";
export const RECORDS_DIR = ".ut-tdd/audit/redteam/records";
export const RESOLUTIONS_PATH = ".ut-tdd/audit/redteam/resolutions.json";
const AUDIT_PREFIX = ".ut-tdd/audit/redteam/";

export interface RepoGatePort {
  /** from..to の変更 path。失敗は throw。 */
  diffNames(from: string, to: string): readonly string[];
  commitExists(ref: string): boolean;
  /** ref 時点の file の本文。file が無ければ undefined。git の失敗は throw。 */
  showAtRef(ref: string, path: string): string | undefined;
  /** ref 時点の dir の file 名。dir が無ければ undefined。git の失敗は throw。 */
  listAtRef(ref: string, path: string): readonly string[] | undefined;
  /** 作業 tree の file の本文。無ければ undefined。 */
  readWorking(path: string): string | undefined;
  /** 作業 tree の dir の file 名。dir が無ければ []。 */
  listDir(path: string): readonly string[];
}

function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return Symbol.for("invalid");
  }
}

function loadBaseline(git: RepoGatePort, baseRef: string): TrustedBaseline | undefined {
  const atBase = git.showAtRef(baseRef, BASELINE_PATH);
  // 導入 PR (base に登録簿も baseline も無い) のときだけ作業 tree の file を使う。
  const text =
    atBase === undefined && git.showAtRef(baseRef, REGISTRY_PATH) === undefined
      ? git.readWorking(BASELINE_PATH)
      : atBase;
  const parsed = parseJson(text);
  return typeof parsed === "object" && parsed !== null ? (parsed as TrustedBaseline) : undefined;
}

function loadRecords(
  git: RepoGatePort,
  findings: Finding[],
): { records: AttackRecord[]; resolutions: Resolution[] } {
  const records: AttackRecord[] = [];
  for (const name of [...git.listDir(RECORDS_DIR)].sort()) {
    if (!name.endsWith(".json")) continue;
    const parsed = parseJson(git.readWorking(`${RECORDS_DIR}/${name}`));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      findings.push({ rule: "record_file_invalid", subject: name });
    } else records.push(parsed as AttackRecord);
  }
  const rawRes = parseJson(git.readWorking(RESOLUTIONS_PATH));
  if (rawRes === undefined) return { records, resolutions: [] };
  if (!Array.isArray(rawRes)) {
    findings.push({ rule: "record_file_invalid", subject: "resolutions.json" });
    return { records, resolutions: [] };
  }
  return { records, resolutions: rawRes as Resolution[] };
}

const successKey = (r: AttackRecord): string | undefined =>
  r?.outcome === "succeeded" &&
  typeof r.scenarioId === "string" &&
  typeof r.targetRevision === "string"
    ? `${r.scenarioId}@${r.targetRevision}`
    : undefined;

/** base にある succeeded の記録が head に残っているかを、内容の組 (scenarioId@targetRevision) で照合する。 */
function removedSuccesses(input: {
  git: RepoGatePort;
  baseRef: string;
  records: readonly AttackRecord[];
  findings: Finding[];
}): void {
  const { git, baseRef, records, findings } = input;
  const head = new Set(records.map(successKey));
  for (const name of [...(git.listAtRef(baseRef, RECORDS_DIR) ?? [])].sort()) {
    if (!name.endsWith(".json")) continue;
    const parsed = parseJson(git.showAtRef(baseRef, `${RECORDS_DIR}/${name}`));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      findings.push({ rule: "base_record_unreadable", subject: name });
      continue;
    }
    const key = successKey(parsed as AttackRecord);
    if (key && !head.has(key)) findings.push({ rule: "record_removed", subject: key });
  }
}

function rerunIds(git: RepoGatePort, records: readonly AttackRecord[], headRef: string): string[] {
  const cache = new Map<string, readonly string[]>();
  const ids = new Set<string>();
  for (const r of records) {
    const rev = r.targetRevision;
    if (typeof rev !== "string" || typeof r.scenarioId !== "string" || !git.commitExists(rev)) {
      continue;
    }
    if (!cache.has(rev)) {
      cache.set(
        rev,
        git.diffNames(rev, headRef).filter((p) => !p.startsWith(AUDIT_PREFIX)),
      );
    }
    const scenario = SCENARIOS.find((s) => s.id === r.scenarioId);
    if (!scenario) continue;
    const stale = prRerunDenial({
      changedPaths: cache.get(rev) ?? [],
      rerunScenarioIds: [],
      scenarios: [scenario],
      surfacePaths: SURFACE_PATHS,
    }).missing;
    if (stale.length === 0) ids.add(scenario.id);
  }
  return [...ids];
}

const RELATIVE_REFERENCE = /(?<![\w./-])\.\.?\/[\w./-]+/g;
const PATH_TOKEN = /[\w.-]+(?:\/[\w.-]+)+/g;

/** 中身の比較の形。相対参照は repo の path に解決し、path は移動表で写す (§11)。 */
function placedForm(file: string, text: string): string {
  return text
    .replace(RELATIVE_REFERENCE, (ref) => posix.join(posix.dirname(file), ref))
    .replace(PATH_TOKEN, (path) => placedAuthoringSourcePath(path) ?? path);
}

/** 移動表の写し先へ動き、path の書き換えのほかに差が無い回帰 test (旧 → 新)。 */
export function movedRegressionTests(
  git: RepoGatePort,
  refs: { base: string; head: string },
  paths: readonly string[],
): ReadonlyMap<string, string> {
  const moved = new Map<string, string>();
  for (const from of paths) {
    const to = placedAuthoringSourcePath(from);
    if (to === null || git.showAtRef(refs.head, from) !== undefined) continue;
    if (git.showAtRef(refs.base, to) !== undefined) continue;
    const before = git.showAtRef(refs.base, from);
    const after = git.showAtRef(refs.head, to);
    if (before === undefined || after === undefined) continue;
    if (placedForm(from, before) === placedForm(to, after)) moved.set(from, to);
  }
  return moved;
}

function evaluate(git: RepoGatePort, baseRef: string, headRef: string): Finding[] {
  const findings: Finding[] = [];
  const testPaths = new Set(
    SCENARIOS.map((s) => s.regressionTest).filter((p) => git.readWorking(p) !== undefined),
  );
  const trustedBaseline = loadBaseline(git, baseRef);
  const baselineTests = new Set((trustedBaseline?.scenarios ?? []).map((s) => s.regressionTest));
  findings.push(
    ...lintThreatScenarioMap({
      threats: THREATS,
      scenarios: SCENARIOS,
      testPaths,
      trustedBaseline,
      surfacePaths: SURFACE_PATHS,
      movedTests: movedRegressionTests(git, { base: baseRef, head: headRef }, [...baselineTests]),
    }).findings,
  );
  const { records, resolutions } = loadRecords(git, findings);
  removedSuccesses({ git, baseRef, records, findings });
  const ctx = {
    scenarioIds: new Set(SCENARIOS.map((s) => s.id)),
    threatDerivedScenarioIds: new Set(
      SCENARIOS.filter((s) => s.threatIds.length > 0).map((s) => s.id),
    ),
  };
  const accepted = records.filter((r) => {
    const lint: FindingsResult = lintAttackRecord(r, ctx);
    findings.push(...lint.findings);
    return lint.ok;
  });
  const gate = evaluateRedTeamReleaseGate({
    scenarios: SCENARIOS,
    records,
    resolutions,
    highImpactProduct: false,
    testPaths,
  });
  findings.push(...gate.reasons);
  const surfaceChanged = prRerunDenial({
    changedPaths: git.diffNames(baseRef, headRef),
    rerunScenarioIds: rerunIds(git, accepted, headRef),
    scenarios: SCENARIOS,
    surfacePaths: SURFACE_PATHS,
  });
  findings.push(...surfaceChanged.findings);
  return findings;
}

/** PR の base と head から、レッドチームの gate の finding を返す。1 件でもあれば失敗。 */
export function evaluateRedTeamRepoGate(input: {
  git: RepoGatePort;
  baseRef: string;
  headRef?: string;
}): FindingsResult {
  let findings: Finding[];
  try {
    findings = evaluate(input.git, input.baseRef, input.headRef ?? "HEAD");
  } catch (error) {
    findings = [
      {
        rule: "repo_gate_unavailable",
        subject: input.baseRef,
        detail: error instanceof Error ? error.message : String(error),
      },
    ];
  }
  return { ok: findings.length === 0, findings };
}

export function renderRedTeamFindings(result: FindingsResult): string {
  return result.findings
    .map((f) => `redteam-gate: ${f.rule} ${f.subject}${f.detail ? ` (${f.detail})` : ""}\n`)
    .join("");
}
